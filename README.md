# Chafy

Player para **Windows** (Go + Wails) e **Android** (APK) para ouvir música, acompanhar letras sincronizadas, gerenciar playlists locais com sincronização gratuita, baixar faixas para uso offline e participar de sessões Jam em tempo real.

---

## Sumário

- [Recursos](#recursos)
- [Como instalar e usar](#como-instalar-e-usar)
- [Atalhos de teclado](#atalhos-de-teclado)
- [Jam (ouvir junto)](#jam-ouvir-junto)
- [Sincronização de playlists e descobertas](#sincronização-de-playlists-e-descobertas)
- [Personalização e privacidade](#personalização-e-privacidade)
- [Aviso do Windows (SmartScreen)](#aviso-do-windows-smartscreen)
- [Desenvolvimento e build](#desenvolvimento-e-build)

---

## Recursos

- **Reprodução contínua:** motor de áudio com recuperação automática em quedas de stream e controle de fila (`Fila & Jam`).
- **Letras ao vivo:** suporte a letras sincronizadas (LRC) com clique para avançar ou voltar na faixa e letras simples.
- **Visualizador reativo:** espectro de barras com partículas, onda dupla horizontal, card de próxima faixa (`// A SEGUIR`) e animação da Miku (com opção de ocultar na aba `Visual`).
- **Playlists e sync gratuito:** importação e atualização incremental de playlists públicas do Spotify e YouTube sem exigir conta Premium.
- **Descobertas do Chafy:** recomendações geradas a partir do histórico de reprodução e das playlists, além de histórico de tocadas recentemente.
- **Biblioteca offline:** download local de faixas para ouvir sem conexão.
- **Sessões Jam:** salas em tempo real via WebSocket com fila compartilhada e sincronização de play, pause, seek e troca de faixa.
- **Contas locais:** autenticação em SQLite com suporte a nome de usuário (`@usuario`) e modo convidado.

---

## Como instalar e usar

### Windows (64-bit)

1. Baixe o arquivo `Chafy-v1.0.0-windows-amd64.zip` na aba **Releases** do repositório.
2. Extraia o conteúdo para uma pasta dedicada (evite rodar direto de dentro do ZIP).
3. Abra `chafy.exe`.
4. Na tela inicial, entre com sua conta, cadastre um novo usuário ou clique em **Continuar sem login.**

### Android (7.0 ou superior)

1. Baixe o arquivo `Chafy-v1.0.0-android.apk` na aba **Releases** do repositório pelo celular.
2. Abra o arquivo baixado e permita a instalação de apps de fontes desconhecidas se o Android solicitar.
3. Abra o **Chafy**, entre com sua conta local ou clique em **Continuar sem login.**
4. Todas as playlists, histórico, descobertas e músicas offline ficam salvas **localmente no celular**, com reprodução em segundo plano e controles na notificação.

---

## Atalhos de teclado

| Atalho | Ação |
| :--- | :--- |
| `Espaço` | Tocar ou pausar |
| `Ctrl + K` (ou `Cmd + K`) | Abrir a Biblioteca na aba de busca |
| `Q` | Abrir ou fechar a gaveta Fila & Jam |
| `Esc` | Fechar modal ou gavetas abertas |

---

## Jam (ouvir junto)

1. Faça login com uma conta no Chafy.
2. Clique em **Jam** na barra superior.
3. Escolha **Criar Jam** (deixe o nome em branco para gerar `Jam#01` automaticamente) ou **Entrar com código** usando o código de 6 caracteres do host.
4. Adicione músicas à fila para compartilhar com os integrantes da sala.

---

## Sincronização de playlists e descobertas

- **Vincular e atualizar:** ao importar uma playlist pública do Spotify ou YouTube, o link fica associado para sincronizações futuras. Em playlists antigas, abra os detalhes e use **Vincular Sync**; depois, use **Sincronizar** na playlist ou **Sync** na lista de playlists para puxar apenas faixas novas.
- **Descobrir:** abra a aba **Descobrir** na Biblioteca para ver recomendações e **Renovar** quando quiser gerar uma nova seleção.

---

## Personalização e privacidade

- **Aparência:** na aba **Visual**, ajuste wallpaper (imagem ou GIF), capa como fundo, desfoque, brilho, cores dinâmicas ou cor fixa, visualizador e exibição da Miku.
- **Servidor:** o cliente vem configurado para `https://musica.ai-uta.online` e permite alterar a URL do servidor nas configurações visuais.
- **Identidade:** o app prioriza o nome de usuário (`@usuario`) na interface e nas salas Jam; contas antigas sem apelido podem definir um na primeira entrada.

---

## Aviso do Windows (SmartScreen)

Como o executável não possui assinatura digital comercial, o Windows pode exibir o aviso *"O Windows protegeu o PC"*. Para prosseguir, clique em **Mais informações** e em **Executar assim mesmo**.

---

## Desenvolvimento e build

```powershell
wails generate module
wails dev
```

Para gerar o binário de distribuição:

```powershell
wails generate module
wails build -clean
```

O executável final é gerado em `build\bin\chafy.exe`.