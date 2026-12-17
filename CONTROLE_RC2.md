# Voando com o DJI RC 2 (RC com tela do Mini 4 Pro)

## Antes de conectar
**Deixe o drone DESLIGADO.** O RC 2 continua sendo um rádio de verdade: com o drone ligado e
vinculado, os sticks usados no simulador também comandam a aeronave real.

## Como usar
1. Ligue o RC 2, espere a tela inicial e conecte-o ao computador com um cabo USB-C **de dados**.
2. Feche o DJI Assistant 2, se estiver aberto.
3. Abra o simulador no **Chrome ou Edge**, por `https://` ou `http://localhost`
   (um endereço como `http://192.168.x.x` não libera o USB).
4. Clique em **🎮 Conectar RC 2** (parte de baixo da tela) e escolha o controle na lista.
   A autorização fica salva no navegador; nas próximas vezes a conexão é automática.

## Comandos
| No RC 2 | No simulador |
|---|---|
| Stick esquerdo ↑ ↓ | Subir / descer (solto = mantém a altitude) |
| Stick esquerdo ← → | Girar |
| Stick direito | Frente, trás e laterais (proporcional) |
| Dois sticks nos cantos de baixo (para dentro ou para fora) | Ligar / desligar motores (CSC) |
| Stick esquerdo todo para baixo perto do chão | Pousar |
| Dial esquerdo | Gimbal |
| Dial direito | Zoom (visão FPV) |

Botões (RTH, foto, C1/C2, chave de modo) **não são lidos**: use mouse e teclado.
O teclado continua funcionando e tem prioridade em cada eixo.

## Se não conectar

**O controle não aparece na lista:** troque o cabo (muitos só carregam) e espere o RC 2 ligar por completo.

**Windows, aparece mas não conecta:** o navegador precisa do driver WinUSB nessa interface.
1. Abra o [Zadig](https://zadig.akeo.ie) e marque *Options > List All Devices*.
2. Selecione **somente** a interface *BULK Interface* (USB ID `2CA3 1021`, interface `00`).
3. Instale o **WinUSB** e reconecte o cabo.

Isso pode afetar o DJI Assistant 2. Para desfazer: Gerenciador de Dispositivos > desinstalar esse
dispositivo marcando a opção de excluir o driver.

**Linux, erro de permissão:**
```bash
echo 'SUBSYSTEM=="usb", ATTR{idVendor}=="2ca3", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/70-dji-rc2.rules
sudo udevadm control --reload-rules && sudo udevadm trigger
```

## Aviso
A leitura usa um protocolo da DJI obtido por engenharia reversa pela comunidade
([dji-rc2-linux-joystick](https://github.com/rusty407/dji-rc2-linux-joystick), MIT). Não é um
recurso oficial, e uma atualização de firmware pode mudar o comportamento.
O simulador envia apenas o pedido de leitura dos sticks.
