/*
 * Controle DJI RC 2 (RC com tela do Mini 4 Pro) via WebUSB.
 *
 * O RC 2 NÃO se apresenta ao computador como joystick. Os sticks são lidos pela interface
 * USB "bulk" do controle, usando o protocolo DUML da DJI. Este módulo envia somente o
 * pedido de leitura dos sticks: não altera configurações nem firmware.
 *
 * Protocolo baseado em https://github.com/rusty407/dji-rc2-linux-joystick (licença MIT).
 * Exige Chrome ou Edge e uma página em https:// ou http://localhost.
 */
(function () {
  'use strict';

  const VENDOR_ID = 0x2ca3;                     // DJI
  const STICK_REQUEST = new Uint8Array([0x55, 0x0d, 0x04, 0x33, 0x0a, 0x06, 0xeb, 0x34, 0x40, 0x06, 0x01, 0x74, 0x24]);
  const RAW_CENTER = 1024, RAW_HALF = 660;      // faixa dos eixos: 364 .. 1684
  const DEADZONE = 0.04;
  const POLL_MS = 20;                           // ~50 leituras por segundo
  const STALE_MS = 300;                         // sem resposta por esse tempo = sticks neutros
  // Posição (dentro do pacote) de cada canal na resposta 06/01
  const CHANNELS = { roll: 12, pitch: 15, throttle: 18, yaw: 21, gimbal: 24, zoom: 27 };

  // ---------------- DUML ----------------
  function crc(data, len, poly, seed) {
    let c = seed;
    for (let i = 0; i < len; i++) {
      c ^= data[i];
      for (let b = 0; b < 8; b++) c = (c & 1) ? (c >>> 1) ^ poly : c >>> 1;
    }
    return c;
  }
  const crc8 = (d, n) => crc(d, n, 0x8c, 0x77);
  const crc16 = (d, n) => crc(d, n, 0x8408, 0x3692);

  function axis(raw) {
    const v = Math.max(-1, Math.min(1, (raw - RAW_CENTER) / RAW_HALF));
    const m = Math.abs(v);
    return m <= DEADZONE ? 0 : Math.sign(v) * (m - DEADZONE) / (1 - DEADZONE);
  }

  /** Recebe bytes em qualquer fatiamento e devolve as leituras de stick com CRC válido. */
  function createParser() {
    let buf = new Uint8Array(0);
    return function feed(chunk) {
      const joined = new Uint8Array(buf.length + chunk.length);
      joined.set(buf); joined.set(chunk, buf.length);
      buf = joined;
      const readings = [];
      let i = 0;
      while (buf.length - i >= 4) {
        const p = buf.subarray(i);
        const len = p[1] | ((p[2] & 0x03) << 8);
        if (p[0] !== 0x55 || crc8(p, 3) !== p[3] || len < 13) { i++; continue; }
        if (p.length < len) break;               // pacote incompleto: espera o restante
        if (crc16(p, len - 2) !== (p[len - 2] | (p[len - 1] << 8))) { i++; continue; }
        // resposta (bit 7) ao comando 06/01, com os seis canais
        if ((p[8] & 0x80) && p[9] === 0x06 && p[10] === 0x01 && len >= 31) {
          const reading = {};
          for (const [name, at] of Object.entries(CHANNELS)) reading[name] = axis(p[at] | (p[at + 1] << 8));
          readings.push(reading);
        }
        i += len;
      }
      buf = buf.slice(i);
      return readings;
    };
  }

  // ---------------- USB ----------------
  const supported = typeof navigator !== 'undefined' && !!navigator.usb;
  let session = null;          // { device, iface, epIn, epOut, alive }
  let connecting = false;
  let last = null, lastAt = 0;
  let ui = null;

  function findInterface(device) {
    const found = [];
    for (const itf of device.configuration.interfaces) {
      const alt = itf.alternate;
      if (alt.interfaceClass !== 0xff || alt.interfaceSubclass === 0x42) continue;   // 0x42 = ADB
      const epIn = alt.endpoints.find(e => e.type === 'bulk' && e.direction === 'in');
      const epOut = alt.endpoints.find(e => e.type === 'bulk' && e.direction === 'out');
      if (epIn && epOut) found.push({ iface: itf.interfaceNumber, epIn: epIn.endpointNumber, epOut: epOut.endpointNumber });
    }
    return found.sort((a, b) => a.iface - b.iface)[0];
  }

  async function open(device) {
    if (session || connecting) return;
    connecting = true;
    setStatus('wait', 'Conectando ao RC 2…');
    try {
      await device.open();
      if (!device.configuration) await device.selectConfiguration(1);
      const found = findInterface(device);
      if (!found) throw new Error('interface de leitura não encontrada. Espere o RC 2 terminar de ligar e reconecte o cabo.');
      await device.claimInterface(found.iface);
      session = { device, ...found, alive: true };
      last = null; lastAt = performance.now();
      readLoop(session);
      pollLoop(session);
    } catch (err) {
      try { await device.close(); } catch (_) { /* já fechado */ }
      console.error('[RC2]', err);
      const denied = err && (err.name === 'SecurityError' || err.name === 'NetworkError');
      setStatus('error', denied
        ? 'USB ocupado ou sem permissão. Feche o DJI Assistant 2 e veja CONTROLE_RC2.md.'
        : `Falha no RC 2: ${err.message}`);
    } finally {
      connecting = false;
    }
  }

  async function readLoop(s) {
    const feed = createParser();
    try {
      while (s.alive) {
        const res = await s.device.transferIn(s.epIn, 1024);
        if (res.status === 'stall') { await s.device.clearHalt('in', s.epIn); continue; }
        if (!res.data || !res.data.byteLength) continue;
        const readings = feed(new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength));
        if (readings.length && s.alive) {
          last = readings[readings.length - 1];
          lastAt = performance.now();
          setStatus('ok', '🎮 RC 2 conectado');
        }
      }
    } catch (err) {
      drop(s, err);
    }
  }

  async function pollLoop(s) {
    try {
      while (s.alive) {
        await s.device.transferOut(s.epOut, STICK_REQUEST);
        await new Promise(r => setTimeout(r, POLL_MS));
        if (s.alive && performance.now() - lastAt > 1500) setStatus('wait', 'RC 2 sem resposta. Verifique o cabo.');
      }
    } catch (err) {
      drop(s, err);
    }
  }

  function drop(s, err) {
    if (!s.alive) return;
    s.alive = false;
    if (session === s) session = null;
    last = null;
    s.device.close().catch(() => {});
    console.warn('[RC2] conexão encerrada:', err && err.message);
    setStatus('off', '🎮 Conectar RC 2');
  }

  /** Precisa ser chamado por um clique (regra do navegador). */
  async function connect() {
    if (!supported) return setStatus('error', 'Este navegador não tem WebUSB. Use Chrome ou Edge.');
    try {
      await open(await navigator.usb.requestDevice({ filters: [{ vendorId: VENDOR_ID }] }));
    } catch (err) {
      if (err.name !== 'NotFoundError') setStatus('error', `Falha no RC 2: ${err.message}`);   // NotFoundError = cancelado
    }
  }

  /** Reconecta sozinho um controle já autorizado antes. */
  async function reconnect() {
    const devices = await navigator.usb.getDevices();
    const rc = devices.find(d => d.vendorId === VENDOR_ID);
    if (rc) await open(rc);
  }

  /** Estado atual dos sticks (-1..1) ou null quando não há leitura recente. */
  function read() {
    return session && last && performance.now() - lastAt < STALE_MS ? last : null;
  }

  // ---------------- Botão de status ----------------
  function setStatus(kind, text) {
    if (!ui || (ui.dataset.kind === kind && ui.textContent === text)) return;
    ui.dataset.kind = kind;
    ui.textContent = text;
    ui.style.borderColor = { ok: '#3ddc84', wait: '#f5c542', error: '#ff4d4f', off: '#8892b0' }[kind];
  }

  function mount() {
    ui = document.createElement('button');
    ui.type = 'button';
    ui.id = 'rc2-status';
    ui.title = 'Controle DJI RC 2 (Mini 4 Pro) via USB';
    ui.style.cssText = 'position:fixed;left:50%;bottom:4px;transform:translateX(-50%);z-index:10000;'
      + 'max-width:92vw;padding:4px 12px;border:1px solid;border-radius:14px;background:rgba(8,12,20,.85);'
      + 'color:#fff;font:600 11px system-ui,sans-serif;cursor:pointer;pointer-events:auto;';
    // Não deixa o botão ficar com foco: a barra de espaço (disparo) não deve "clicar" nele.
    ui.addEventListener('mousedown', e => e.preventDefault());
    ui.addEventListener('click', () => { ui.blur(); if (!session) connect(); });
    document.body.appendChild(ui);
    setStatus('off', '🎮 Conectar RC 2');
    if (!supported) return;
    navigator.usb.addEventListener('connect', e => { if (e.device.vendorId === VENDOR_ID) open(e.device).catch(console.error); });
    navigator.usb.addEventListener('disconnect', e => { if (session && e.device === session.device) drop(session, new Error('cabo desconectado')); });
    reconnect().catch(err => console.warn('[RC2]', err));
  }

  if (typeof document !== 'undefined') {
    if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  }

  const api = { read, connect, createParser, STICK_REQUEST, crc8, crc16 };
  if (typeof window !== 'undefined') window.RC2 = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
