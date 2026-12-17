/*
 * Controle DJI RC 2 (RC com tela do Mini 4 Pro) via WebUSB  —  v2 (com diagnóstico)
 *
 * O RC 2 NÃO se apresenta ao computador como joystick. Os sticks são lidos pela interface
 * USB "bulk" do controle, usando o protocolo DUML da DJI. Este módulo envia somente o
 * pedido de leitura dos sticks: não altera configurações nem firmware.
 *
 * Novidades da v2:
 *  - Todo passo USB (open, claimInterface, transferOut) tem timeout: nada fica preso em
 *    "Conectando ao RC 2…" para sempre.
 *  - Clicar no botão sempre recomeça a conexão do zero (antes, uma abertura travada
 *    bloqueava novos cliques).
 *  - Testa todas as interfaces "bulk" candidatas até achar a que responde.
 *  - Painel de diagnóstico (botão 🛠): descritores USB, bytes enviados/recebidos e valores
 *    dos sticks ao vivo. O botão "Copiar" leva o log completo para análise.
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
  // Tempos limite (ms). Mutável para testes.
  const CFG = { step: 4000, out: 1500, probe: 3000 };

  // ---------------- Log / diagnóstico ----------------
  const logLines = [];
  let logEl = null, axesEl = null, logOpen = false, renderQueued = false;

  function log(msg) {
    const t = (performance.now() / 1000).toFixed(1).padStart(6);
    logLines.push(`${t}s ${msg}`);
    if (logLines.length > 300) logLines.shift();
    if (typeof console !== 'undefined' && console.log) console.log('[RC2]', msg);
    renderLog();
  }

  function renderLog() {
    if (!logOpen || !logEl || renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      logEl.textContent = logLines.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    });
  }

  const hex2 = n => n.toString(16).padStart(2, '0');
  const hex4 = n => n.toString(16).padStart(4, '0');
  const hexBytes = (u8, max = 48) =>
    Array.from(u8.subarray(0, max)).map(hex2).join(' ') + (u8.length > max ? ` … (+${u8.length - max})` : '');

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function withTimeout(promise, ms, label) {
    let timer;
    promise.catch(() => { /* evita "unhandled rejection" se perder a corrida */ });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`${label} não respondeu em ${(ms / 1000).toFixed(1)}s`);
        e.name = 'TimeoutError';
        e.step = label;
        reject(e);
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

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

  /**
   * Recebe bytes em qualquer fatiamento e devolve as leituras de stick com CRC válido.
   * `onPacket` (opcional) é chamado para QUALQUER pacote DUML com CRC válido (diagnóstico).
   */
  function createParser(onPacket) {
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
        if (onPacket) onPacket({ len, sender: p[4], receiver: p[5], type: p[8], set: p[9], id: p[10], bytes: p.subarray(0, len) });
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

  // ---------------- Chave de modo de voo C / N / S ----------------
  // O pacote de sticks do RC 2 não traz a chave. Em vez de supor onde ela está, o módulo aprende:
  // o usuário põe a chave em C, N, S e C de novo, e procuramos o byte (de qualquer pacote recebido)
  // que fica estável em cada posição, é diferente nas três e volta ao valor original.
  const MODE_STORE = 'rc2.modeMap.v1';
  const MODE_NAMES = ['C', 'N', 'S'];
  const STICK_BYTES = new Set();
  Object.values(CHANNELS).forEach(at => { STICK_BYTES.add(at); STICK_BYTES.add(at + 1); });
  let modeCfg = null;            // { msg: '80:06/01:32', idx: 11, values: [vC, vN, vS] }
  let modeNow = null;            // 0 = C, 1 = N, 2 = S, null = desconhecido
  let learning = null;           // { snap: Map<chave, Set<valor>> } só durante a captura
  try { modeCfg = JSON.parse(localStorage.getItem(MODE_STORE) || 'null'); } catch (_) { modeCfg = null; }

  const msgKey = p => `${hex2(p.type)}:${hex2(p.set)}/${hex2(p.id)}:${p.len}`;

  function onDuml(p) {
    if (learning) {
      const mk = msgKey(p), end = p.len - 2;
      for (let i = 11; i < end; i++) {
        if (p.set === 0x06 && p.id === 0x01 && STICK_BYTES.has(i)) continue;   // valores dos sticks mudam sempre
        const k = `${mk}@${i}`;
        let set = learning.snap.get(k);
        if (!set) { set = new Set(); learning.snap.set(k, set); }
        set.add(p.bytes[i]);
      }
    }
    if (modeCfg && msgKey(p) === modeCfg.msg) {
      const pos = modeCfg.values.indexOf(p.bytes[modeCfg.idx]);
      if (pos >= 0) modeNow = pos;
    }
  }

  /** caps = uma captura por passo; order = posição da chave em cada passo (C, N, S, C). */
  function findModeByte(caps, order) {
    order = order || [0, 1, 2, 0];
    const found = [];
    for (const k of caps[0].keys()) {
      const byPos = [];
      let ok = true;
      for (let n = 0; n < caps.length && ok; n++) {
        const set = caps[n].get(k);
        if (!set || set.size !== 1) { ok = false; break; }
        const v = [...set][0], pos = order[n];
        if (byPos[pos] === undefined) byPos[pos] = v; else if (byPos[pos] !== v) ok = false;
      }
      if (ok && byPos.length === 3 && new Set(byPos).size === 3) found.push({ key: k, values: byPos });
    }
    const fast = c => (c.key.includes(':06/01:') ? 0 : 1);       // prefere o pacote de sticks (50 Hz)
    return found.sort((a, b) => fast(a) - fast(b) || a.key.localeCompare(b.key));
  }

  const LEARN_STEPS = ['C (Cine)', 'N (Normal)', 'S (Sport)', 'C (Cine) de novo'];
  let learnCaps = null, learnBusy = false, modeBtn = null, modeMsg = '';

  async function learnClick(ev) {
    if (learnBusy) return;
    if (ev && ev.shiftKey) {                                    // Shift + clique apaga a configuração
      modeCfg = null; modeNow = null; learnCaps = null; modeMsg = '';
      try { localStorage.removeItem(MODE_STORE); } catch (_) { /* ok */ }
      log('chave C/N/S: configuração apagada');
      return;
    }
    if (!session || !session.gotReading) { modeMsg = 'Conecte o RC 2 primeiro'; setTimeout(() => { modeMsg = ''; }, 2500); return; }
    if (!learnCaps) { learnCaps = []; log('chave C/N/S: aprendizado iniciado'); return; }   // 1º clique só mostra o passo
    learnBusy = true;
    const step = learnCaps.length;
    modeMsg = `Lendo ${LEARN_STEPS[step]}… não mexa`;
    learning = { snap: new Map() };
    await sleep(600);                                           // dá tempo de a chave assentar
    learning.snap = new Map();
    await sleep(3000);                                          // pacotes lentos (00/81) chegam ~1x por segundo
    learnCaps.push(learning.snap);
    learning = null;
    learnBusy = false;
    if (learnCaps.length < LEARN_STEPS.length) { modeMsg = ''; return; }
    const caps = learnCaps; learnCaps = null;
    const found = findModeByte(caps);
    log(`chave C/N/S: bytes observados por passo = ${caps.map(c => c.size).join(', ')}; candidatos = ${found.length}`);
    found.slice(0, 8).forEach(c => log(`  candidato ${c.key} valores C/N/S = ${c.values.join('/')}`));
    if (!found.length) { modeMsg = 'Não achei a chave nos dados do RC 2. Veja o log 🛠'; setTimeout(() => { modeMsg = ''; }, 6000); return; }
    const [msg, idx] = found[0].key.split('@');
    modeCfg = { msg, idx: Number(idx), values: found[0].values };
    modeNow = null;
    try { localStorage.setItem(MODE_STORE, JSON.stringify(modeCfg)); } catch (_) { /* sem armazenamento: vale só nesta sessão */ }
    log(`chave C/N/S: usando ${found[0].key} -> ${JSON.stringify(modeCfg.values)}`);
    modeMsg = '';
  }

  function modeLabel() {
    if (modeMsg) return `🎚 ${modeMsg}`;
    if (learnCaps) return `🎚 Ponha a chave em ${LEARN_STEPS[learnCaps.length]} e clique aqui (${learnCaps.length + 1}/${LEARN_STEPS.length})`;
    if (modeCfg) return `🎚 Chave: ${modeNow == null ? '?' : MODE_NAMES[modeNow]}`;
    return '🎚 Configurar chave C/N/S';
  }

  // ---------------- USB ----------------
  const supported = typeof navigator !== 'undefined' && !!navigator.usb;
  let session = null;          // { device, iface, epIn, epOut, alive, ... }
  let currentDevice = null;    // dispositivo da tentativa em andamento (para poder fechar se travar)
  let attemptId = 0;           // invalida tentativas antigas
  let connecting = false;
  let last = null, lastAt = 0;
  let ui = null;

  /** Todas as interfaces com endpoints bulk IN e OUT, as mais prováveis primeiro. */
  function findCandidates(device) {
    const primary = [], fallback = [];
    for (const itf of device.configuration.interfaces) {
      for (const alt of itf.alternates) {
        const epIn = alt.endpoints.find(e => e.type === 'bulk' && e.direction === 'in');
        const epOut = alt.endpoints.find(e => e.type === 'bulk' && e.direction === 'out');
        if (!epIn || !epOut) continue;
        const cand = { iface: itf.interfaceNumber, alt: alt.alternateSetting, epIn: epIn.endpointNumber, epOut: epOut.endpointNumber };
        if (alt.interfaceClass === 0xff && alt.interfaceSubclass !== 0x42) primary.push(cand);   // 0x42 = ADB
        else if (alt.interfaceSubclass !== 0x42) fallback.push(cand);
      }
    }
    const byIface = (a, b) => a.iface - b.iface || a.alt - b.alt;
    return primary.sort(byIface).concat(fallback.sort(byIface));
  }

  function dumpDevice(device) {
    log(`Dispositivo: ${device.manufacturerName || '?'} / ${device.productName || '?'}  VID ${hex4(device.vendorId)} PID ${hex4(device.productId)}  serial ${device.serialNumber || '?'}`);
    for (const cfg of device.configurations || []) {
      log(`Configuração ${cfg.configurationValue}${device.configuration && device.configuration.configurationValue === cfg.configurationValue ? ' (ativa)' : ''}`);
      for (const itf of cfg.interfaces) {
        for (const alt of itf.alternates) {
          log(`  Interface ${itf.interfaceNumber}.${alt.alternateSetting}  classe ${hex2(alt.interfaceClass)} sub ${hex2(alt.interfaceSubclass)} proto ${hex2(alt.interfaceProtocol)}  nome=${alt.interfaceName || '-'}  claimed=${itf.claimed}`);
          for (const ep of alt.endpoints) log(`    EP ${ep.endpointNumber} ${ep.direction} ${ep.type} (máx ${ep.packetSize} B)`);
        }
      }
    }
  }

  async function openDevice(device) {
    await withTimeout(device.open(), CFG.step, 'device.open');
    if (!device.configuration) await withTimeout(device.selectConfiguration(1), CFG.step, 'selectConfiguration');
  }

  async function resetDevice(device) {
    try { await withTimeout(device.close(), 2000, 'device.close'); } catch (e) { log(`close: ${e.message}`); }
    await sleep(150);
    await openDevice(device);
  }

  /** Encerra tudo (sessão e tentativa em andamento). Seguro de chamar a qualquer momento. */
  async function teardown() {
    attemptId++;
    const s = session, dev = currentDevice;
    session = null; last = null; modeNow = null; connecting = false; currentDevice = null;
    if (s) s.alive = false;
    const target = (s && s.device) || dev;
    if (target) { try { await withTimeout(target.close(), 2000, 'device.close'); } catch (_) { /* já fechado */ } }
  }

  async function connectDevice(device) {
    await teardown();
    const my = ++attemptId;
    connecting = true;
    currentDevice = device;
    log('--- nova tentativa de conexão ---');
    setStatus('wait', 'Conectando ao RC 2…');
    const stats = { rx: 0, bytes: 0, tx: 0 };
    try {
      await openDevice(device);
      dumpDevice(device);
      const cands = findCandidates(device);
      if (!cands.length) {
        const e = new Error('nenhuma interface USB "bulk" encontrada');
        e.name = 'NoResponse';
        e.hint = 'RC 2 sem interface de leitura. Espere ele ligar por completo, troque o cabo (precisa ser de dados) e veja o log 🛠.';
        throw e;
      }
      for (let k = 0; k < cands.length; k++) {
        if (my !== attemptId) return;
        const s = await tryCandidate(device, cands[k], my, stats);
        if (s) return;                                 // conectou
        if (my !== attemptId) return;
        if (k < cands.length - 1) await resetDevice(device);
      }
      const e = new Error('sem leitura válida');
      e.name = 'NoResponse';
      e.hint = stats.rx === 0
        ? 'O RC 2 não respondeu ao pedido de sticks (nenhum byte recebido). Abra o log 🛠 e envie o texto para análise.'
        : 'O RC 2 respondeu, mas sem o pacote de sticks esperado (formato/firmware diferente). Abra o log 🛠 e envie o texto para análise.';
      throw e;
    } catch (err) {
      if (my !== attemptId) return;
      log(`ERRO: ${err.name}: ${err.message}`);
      session = null;
      try { await withTimeout(device.close(), 2000, 'device.close'); } catch (_) { /* ok */ }
      setStatus('error', friendly(err));
    } finally {
      if (my === attemptId) { connecting = false; currentDevice = null; }
    }
  }

  async function tryCandidate(device, cand, my, stats) {
    log(`Testando interface ${cand.iface}.${cand.alt}  (EP in ${cand.epIn} / out ${cand.epOut})`);
    setStatus('wait', `RC 2: testando interface ${cand.iface}…`);
    await withTimeout(device.claimInterface(cand.iface), CFG.step, 'claimInterface');
    if (cand.alt) await withTimeout(device.selectAlternateInterface(cand.iface, cand.alt), CFG.step, 'selectAlternateInterface');
    for (const [dir, ep] of [['in', cand.epIn], ['out', cand.epOut]]) {
      try { await withTimeout(device.clearHalt(dir, ep), 1500, 'clearHalt'); } catch (e) { log(`clearHalt ${dir}: ${e.message}`); }
    }
    const s = {
      device, iface: cand.iface, epIn: cand.epIn, epOut: cand.epOut,
      alive: true, probing: true, gotReading: false, rx: 0, rxBytes: 0, tx: 0, unknownLogged: 0
    };
    session = s; last = null; lastAt = performance.now();
    readLoop(s);
    pollLoop(s);

    const t0 = performance.now();
    while (my === attemptId && s.alive && !s.gotReading && performance.now() - t0 < CFG.probe) await sleep(40);
    s.probing = false;
    stats.rx += s.rx; stats.bytes += s.rxBytes; stats.tx += s.tx;
    if (s.gotReading && s.alive && my === attemptId) { log(`Interface ${cand.iface} respondeu. Conectado.`); return s; }
    log(`Interface ${cand.iface}: sem leitura válida (TX ${s.tx}, RX ${s.rx} pacotes / ${s.rxBytes} bytes)`);
    s.alive = false;
    if (session === s) session = null;
    return null;
  }

  async function readLoop(s) {
    const feed = createParser(p => {
      onDuml(p);
      if (s.unknownLogged < 12 && !(p.set === 0x06 && p.id === 0x01)) {
        s.unknownLogged++;
        log(`pacote DUML: de ${hex2(p.sender)} para ${hex2(p.receiver)} tipo ${hex2(p.type)} cmd ${hex2(p.set)}/${hex2(p.id)} len ${p.len}`);
      }
    });
    try {
      while (s.alive) {
        const res = await s.device.transferIn(s.epIn, 1024);
        if (!s.alive) return;
        if (res.status === 'stall') { await s.device.clearHalt('in', s.epIn); continue; }
        if (!res.data || !res.data.byteLength) continue;
        const bytes = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
        s.rx++; s.rxBytes += bytes.length;
        if (s.rx <= 10) log(`RX #${s.rx} (${bytes.length} B): ${hexBytes(bytes)}`);
        const readings = feed(bytes);
        if (readings.length) {
          last = readings[readings.length - 1];
          lastAt = performance.now();
          if (!s.gotReading) {
            s.gotReading = true;
            log(`Primeira leitura válida: ${JSON.stringify(last, (k, v) => typeof v === 'number' ? Math.round(v * 100) / 100 : v)}`);
          }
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
        const res = await withTimeout(s.device.transferOut(s.epOut, STICK_REQUEST), CFG.out, 'transferOut');
        if (res && res.status === 'stall') await s.device.clearHalt('out', s.epOut);
        s.tx++;
        if (s.tx <= 3) log(`TX #${s.tx}: ${hexBytes(STICK_REQUEST)}`);
        await sleep(POLL_MS);
        if (s.alive && s.gotReading && performance.now() - lastAt > 1500) setStatus('wait', 'RC 2 sem resposta. Verifique o cabo.');
      }
    } catch (err) {
      drop(s, err);
    }
  }

  function drop(s, err) {
    if (!s.alive) return;
    s.alive = false;
    if (session === s) { session = null; last = null; }
    log(`conexão encerrada: ${err && err.name}: ${err && err.message}`);
    if (s.probing) return;                         // a tentativa em andamento decide o que mostrar
    s.device.close().catch(() => {});
    const gone = err && /desconect|disconnect|no device/i.test(err.message || '');
    if (gone) setStatus('off', '🎮 Conectar RC 2');
    else setStatus('error', friendly(err));
  }

  function friendly(err) {
    const m = (err && err.message) || String(err);
    const n = err && err.name;
    if (n === 'NoResponse') return err.hint;
    if (n === 'TimeoutError') return `USB travou em "${err.step}". Feche o DJI Assistant 2, troque o cabo e veja o log 🛠.`;
    if (n === 'SecurityError' || /access denied/i.test(m)) return 'Sem permissão no USB. No Windows instale o WinUSB (Zadig) — veja CONTROLE_RC2.md. Log: 🛠';
    if (n === 'NetworkError') return `USB ocupado ou desconectado (${m}). Feche o DJI Assistant 2 e reconecte o cabo. Log: 🛠`;
    return `Falha no RC 2: ${m}. Log: 🛠`;
  }

  /** Precisa ser chamado por um clique (regra do navegador). Sempre recomeça do zero. */
  async function connect() {
    if (!supported) return setStatus('error', 'Este navegador não tem WebUSB. Use Chrome ou Edge.');
    let device;
    try {
      device = await navigator.usb.requestDevice({ filters: [{ vendorId: VENDOR_ID }] });
    } catch (err) {
      if (err.name !== 'NotFoundError') {            // NotFoundError = cancelado
        log(`requestDevice: ${err.name}: ${err.message}`);
        setStatus('error', `Falha no RC 2: ${err.message}`);
      }
      return;
    }
    await connectDevice(device);
  }

  /** Reconecta sozinho um controle já autorizado antes. */
  async function reconnect() {
    const devices = await navigator.usb.getDevices();
    log(`getDevices: ${devices.length} dispositivo(s) autorizado(s)`);
    const rc = devices.find(d => d.vendorId === VENDOR_ID);
    if (rc) await connectDevice(rc);
  }

  /** Estado atual dos sticks (-1..1) ou null quando não há leitura recente. */
  function read() {
    if (!(session && session.gotReading && last && performance.now() - lastAt < STALE_MS)) return null;
    last.mode = modeCfg ? modeNow : null;                       // 0 = C, 1 = N, 2 = S
    return last;
  }

  // ---------------- Botão de status + painel de diagnóstico ----------------
  function setStatus(kind, text) {
    if (!ui || (ui.dataset.kind === kind && ui.textContent === text)) return;
    ui.dataset.kind = kind;
    ui.textContent = text;
    ui.title = text;
    ui.style.borderColor = { ok: '#3ddc84', wait: '#f5c542', error: '#ff4d4f', off: '#8892b0' }[kind];
  }

  function mkBtn(label, title) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.title = title || '';
    b.style.cssText = 'padding:4px 10px;border:1px solid #8892b0;border-radius:14px;background:rgba(8,12,20,.85);'
      + 'color:#fff;font:600 11px system-ui,sans-serif;cursor:pointer;pointer-events:auto;';
    // Não deixa o botão ficar com foco: a barra de espaço (disparo) não deve "clicar" nele.
    b.addEventListener('mousedown', e => e.preventDefault());
    return b;
  }

  function mount() {
    const bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;left:50%;bottom:4px;transform:translateX(-50%);z-index:10000;'
      + 'max-width:96vw;display:flex;gap:4px;align-items:center;pointer-events:none;';

    ui = mkBtn('🎮 Conectar RC 2', 'Controle DJI RC 2 (Mini 4 Pro) via USB');
    ui.id = 'rc2-status';
    ui.style.maxWidth = '70vw';
    ui.style.whiteSpace = 'normal';
    ui.addEventListener('click', () => { ui.blur(); connect(); });

    const logBtn = mkBtn('🛠', 'Diagnóstico do RC 2');
    logBtn.addEventListener('click', () => { logBtn.blur(); toggleLog(); });

    modeBtn = mkBtn('🎚 Configurar chave C/N/S', 'Clique para configurar a chave de modo (C/N/S). Shift+clique apaga a configuração.');
    modeBtn.style.maxWidth = '60vw';
    modeBtn.addEventListener('click', ev => { modeBtn.blur(); learnClick(ev); });
    setInterval(() => { const t = modeLabel(); if (modeBtn.textContent !== t) modeBtn.textContent = t; }, 250);

    bar.appendChild(ui);
    bar.appendChild(modeBtn);
    bar.appendChild(logBtn);
    document.body.appendChild(bar);
    buildLogPanel();
    setStatus('off', '🎮 Conectar RC 2');
    log(`RC2 v2 carregado. WebUSB ${supported ? 'disponível' : 'INDISPONÍVEL'}. ${navigator.userAgent}`);
    if (!supported) return;
    navigator.usb.addEventListener('connect', e => {
      if (e.device.vendorId === VENDOR_ID && !connecting && !session) connectDevice(e.device).catch(err => log(String(err)));
    });
    navigator.usb.addEventListener('disconnect', e => {
      if (currentDevice === e.device || (session && e.device === session.device)) {
        log('cabo desconectado');
        teardown().then(() => setStatus('off', '🎮 Conectar RC 2'));
      }
    });
    reconnect().catch(err => log(`reconnect: ${err && err.message}`));
  }

  function buildLogPanel() {
    const panel = document.createElement('div');
    panel.id = 'rc2-log';
    panel.style.cssText = 'position:fixed;left:50%;bottom:34px;transform:translateX(-50%);z-index:10001;display:none;'
      + 'width:min(94vw,640px);max-height:50vh;flex-direction:column;background:rgba(6,9,16,.95);color:#cfe3ff;'
      + 'border:1px solid #3a4560;border-radius:8px;font:11px ui-monospace,Menlo,Consolas,monospace;pointer-events:auto;';
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;gap:6px;align-items:center;padding:6px;border-bottom:1px solid #3a4560;';
    axesEl = document.createElement('span');
    axesEl.style.cssText = 'flex:1;color:#9fe3b0;';
    axesEl.textContent = 'sticks: sem leitura';
    const copy = mkBtn('Copiar log');
    const clear = mkBtn('Limpar');
    const close = mkBtn('Fechar');
    copy.addEventListener('click', async () => {
      const text = logLines.join('\n');
      try { await navigator.clipboard.writeText(text); }
      catch (_) {
        const ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); } catch (__) { /* sem suporte */ }
        ta.remove();
      }
      copy.textContent = 'Copiado!'; setTimeout(() => { copy.textContent = 'Copiar log'; }, 1500);
    });
    clear.addEventListener('click', () => { logLines.length = 0; renderLog(); });
    close.addEventListener('click', toggleLog);
    head.append(axesEl, copy, clear, close);
    logEl = document.createElement('pre');
    logEl.style.cssText = 'margin:0;padding:6px;overflow:auto;white-space:pre-wrap;word-break:break-all;flex:1;';
    panel.append(head, logEl);
    document.body.appendChild(panel);
    setInterval(() => {
      if (!logOpen) return;
      const r = read();
      axesEl.textContent = r
        ? `sticks  roll ${r.roll.toFixed(2)}  pitch ${r.pitch.toFixed(2)}  acel ${r.throttle.toFixed(2)}  yaw ${r.yaw.toFixed(2)}`
        : 'sticks: sem leitura';
    }, 200);
  }

  function toggleLog() {
    logOpen = !logOpen;
    const panel = document.getElementById('rc2-log');
    if (panel) panel.style.display = logOpen ? 'flex' : 'none';
    if (logOpen) renderLog();
  }

  if (typeof document !== 'undefined') {
    if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  }

  const api = { read, connect, createParser, findModeByte, STICK_REQUEST, crc8, crc16, getLog: () => logLines.join('\n'), _connectDevice: connectDevice, _cfg: CFG };
  if (typeof window !== 'undefined') window.RC2 = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
