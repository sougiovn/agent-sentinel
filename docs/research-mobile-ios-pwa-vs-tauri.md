# Pesquisa: Agent Sentinel no Mobile (iOS) — PWA via AuthProxy vs. Tauri v2 iOS

**Data:** 2026-11-27  
**Contexto:** Executar o `sentinel-daemon` de forma persistente na `my-server` (onde já rodam `agy`, `opencode`, `claude`, `codex`, `rex`, `herdr` e `authproxy`) e usar o **iPhone** (na mesma rede Tailscale) como um cliente rico para conversar com o **Antigravity (`agy`)** e demais agentes sem precisar recorrer a SSH/terminal no Rex.

---

## Resumo Executivo (TL;DR)

1. **Sua intuição arquitetural está 100% correta:** o `sentinel-daemon` fica na `my-server` como *control plane* persistente (mantendo sessões ACP, SQLite, worktrees, Diff e `libghostty-vt` vivos mesmo com o celular desligado), e o iPhone atua como um **thin client HTTP + WebSocket** sobre Tailscale HTTPS.
2. **No iOS, tanto o PWA quanto o Tauri v2 iOS rodam no mesmo motor WebKit (`WKWebView`).** A UI em SolidJS 2.0 + Tailwind v4 (`apps/desktop-ui`) é **100% reaproveitável** nos dois cenários.
3. **Veredito recomendado (estratégia em 2 passos):**
   - **Passo 1 (Melhor custo-benefício imediato): PWA mobile-first hospedado atrás do AuthProxy** (`https://my-server.my-tailnet.ts.net:8448/apps/sentinel/` com `admin_only: true`). Entrega app standalone na tela inicial do iPhone, **Web Push nativo no iOS 16.4+** (sem conta paga Apple!), HTTPS automático da Tailscale, autenticação via `X-Proxy-Identity`, zero Mac/Xcode, zero expiração de certificado e atualização instantânea na VPS.
   - **Passo 2 (Opcional no futuro): Tauri v2 iOS** usando exatamente a mesma UI SolidJS 2.0 apontando para o mesmo endpoint HTTPS do AuthProxy, caso você queira FaceID/Keychain nativo, haptics/Swift plugins ou Share Sheet — sabendo dos custos (Mac com Xcode obrigatório + conta Apple Developer US$ 99/ano para evitar expiração de 7 dias).

---

## 1. Arquitetura Comum: Daemon na VPS + Thin Client no iPhone

Com a Fase 2 já implementada na branch `feat/v2-spike`, o `sentinel-daemon` já expõe tudo via HTTP REST + WebSocket (`/api/*`, `/ws`, `/ws/terminals/{id}`) com CORS habilitado e autenticação por Bearer token.

```text
┌──────────────────────────────┐          Tailscale WireGuard (HTTPS/WSS)          ┌──────────────────────────────────────────┐
│ iPhone (PWA ou Tauri v2 iOS) │ ◄───────────────────────────────────────────────► │ my-server (Tailscale Serve -> AuthProxy)       │
│                              │                                                   │                                          │
│ • Chat ACP rico (agy/etc.)   │   HTTPS + WSS (/apps/sentinel/api/* & /ws)        │  AuthProxy (127.0.0.1:18097 / porta 8448)    │
│ • Botões Allow / Deny        │                                                   │   └─ valida Tailscale + injeta           │
│ • Diff Viewer (Unified)      │                                                   │      X-Proxy-Identity (JWT Ed25519)      │
│ • Terminal Ghostty opcional  │                                                   │              │                           │
│ • Web Push (APNs via VAPID)  │ ◄─────── Apple Push (Web Push / APNs) ──────────  │              ▼                           │
└──────────────────────────────┘                                                   │  sentinel-daemon (127.0.0.1:47821, host) │
                                                                                   │   • Serve static dist/ (SolidJS 2.0)     │
                                                                                   │   • ACP: agy, opencode, codex, claude    │
                                                                                   │   • SQLite WAL + Diff + Worktrees + PTY  │
                                                                                   └──────────────────────────────────────────┘
```

### Por que o `sentinel-daemon` deve rodar nativamente no host (como o `ai-memory`)?
Diferente de apps comuns do AuthProxy que rodam em Docker Compose, o Agent Sentinel precisa executar os binários do host (`agy acp`, `opencode acp`, `claude`, `codex`, `gh`, `git`, `rex`, `herdr`) e acessar `/home/user/repos/*`.

No `/home/user/apps/auth-proxy/apps.yaml`, o `ai-memory` já usa exatamente esse padrão para serviços nativos do host:
- Roda em loopback (`127.0.0.1:<porta>`), nunca `0.0.0.0`.
- Registrado no AuthProxy com `admin_only: true` (servido apenas na porta `8448`, visível somente para o dono da VPS) e **sem bloco `deploy` Docker**.
- **Zero portas extras no Tailscale Serve** (AuthProxy continua sendo o ponto único de entrada HTTPS).

---

## 2. Comparativo Técnico: PWA via AuthProxy vs. Tauri v2 iOS

| Critério | PWA via AuthProxy (iOS Safari Standalone) | Tauri v2 iOS (App Nativo + WKWebView) |
|---|---|---|
| **Motor de renderização** | WebKit (Safari standalone) | WebKit (`WKWebView` — mesmo motor) |
| **Código de UI** | 100% SolidJS 2.0 (`apps/desktop-ui`) | 100% SolidJS 2.0 (`apps/desktop-ui`) |
| **Requisito de build** | Compila direto na `my-server` (`bun run build`) | **Exige macOS físico + Xcode** (regra Apple) |
| **Custo / Assinatura Apple** | **$0** — nunca expira | Conta gratuita: **expira a cada 7 dias** (limite 3 apps). Conta paga ($99/ano): TestFlight dura **90 dias** por build / Ad-Hoc **1 ano** |
| **Deploy & Updates** | Instantâneo ao rebuildar na VPS | Recompilar no Mac + subir TestFlight / instalar via Xcode |
| **TLS / Rede Tailscale** | HTTPS automático via Tailscale Serve + AuthProxy | Se usar HTTPS do AuthProxy: funciona sem mexer no ATS. Se usar IP `100.x` HTTP puro: exige `NSAllowsArbitraryLoads` no `Info.plist` |
| **Autenticação** | Automática via Tailscale + AuthProxy (`X-Proxy-Identity` JWT Ed25519 validado contra `jwks.json`) | Precisa gerenciar Bearer token (ou cookie/OAuth) salvo no Keychain/storage |
| **Notificações (app fechado)** | **Sim — Web Push nativo (iOS 16.4+)** com VAPID (grátis, sem conta Apple Developer!) | Requer **APNs** + plugin (`tauri-plugin-mobile-push`) + **conta Apple Developer paga** + capability Push no Xcode |
| **WebSocket em background** | iOS suspende WS segundos após minimizar/bloquear tela | **Mesma restrição do iOS:** `WKWebView` também suspende WS em background |
| **Safe Area & Teclado Virtual** | `viewport-fit=cover`, `env(safe-area-inset-*)`, `100dvh` e `window.visualViewport` | Mesmo CSS + precisa configurar `scrollView.contentInsetAdjustmentBehavior = .never` via plugin Swift (`tauri-plugin-ios-webview-insets`) |
| **WASM (`@wterm/ghostty`)** | Funciona no Safari iOS (terminal opcional para fallback; modo ACP chat nem precisa de WASM!) | Funciona no `WKWebView`; `SharedArrayBuffer` (se usado) exige headers COOP/COEP |
| **Recursos exclusivos nativos** | Limitados às Web APIs (Clipboard, Share, Web Push, Vibration limitada) | FaceID/Biometria, Keychain, Haptics nativos, Siri Shortcuts, Share Extension |

---

## 3. Detalhes Críticos de Plataforma (Verificados em Fontes Primárias)

### A. Suspensão de WebSocket no iOS (Vale para PWA *e* Tauri!)
- O iOS suspende conexões WebSocket e execução JS assim que o app vai para background ou a tela bloqueia (tanto em Safari PWA quanto em `WKWebView` do Tauri).
- **Por que nossa arquitetura já sobrevive perfeitamente a isso:**
  1. Os agentes (`agy`, `opencode`, etc.) rodam **no `sentinel-daemon` da VPS**, não no celular. Se o iPhone dormir no meio de um turno longo do `agy`, o turno continua normalmente na VPS e tudo fica persistido no SQLite.
  2. Quando você desbloqueia o iPhone e volta ao app, basta disparar reconexão imediata em `visibilitychange` (`document.visibilityState === "visible"`) + `online` + `focus`, ressincronizando o histórico da sessão via `GET /api/sessions/{id}`.
  3. Enquanto o celular está bloqueado, **Web Push** avisa na tela bloqueada quando o agente:
     - precisa de uma aprovação (`approval_requested`),
     - terminou o turno (`turn_finished`),
     - encontrou erro ou novo comentário humano em PR.

### B. Web Push em PWA no iOS (iOS 16.4+) — Os 4 Requisitos Obrigatórios da Apple
Segundo a documentação oficial do WebKit e da Apple:
1. **Instalado na Tela Inicial ("Add to Home Screen"):** Web Push no iOS **só existe** quando o app é aberto pelo ícone da Tela Inicial, nunca numa aba comum do Safari.
2. **Manifesto com `display: "standalone"` (ou `"fullscreen"`):** `manifest.webmanifest` servido sob o mount (`/apps/sentinel/manifest.webmanifest`) com `start_url: "/apps/sentinel/"`, `scope: "/apps/sentinel/"` e ícones PNG `192x192` e `512x512`.
3. **Inscrição iniciada por gesto do usuário:** `pushManager.subscribe()` precisa ser chamado no clique de um botão explícito (ex: *"Ativar Notificações"*).
4. **Proibido push silencioso:** Todo evento `push` no Service Worker **tem** que chamar `self.registration.showNotification(...)`. Se falhar repetidamente, o iOS revoga a permissão automaticamente. Além disso, tokens JWT VAPID não devem ser regerados mais de 1x por hora (regra de rate-limit da Apple APNs).

> **Bônus gigante:** Web Push via VAPID usa o serviço Web Push público da Apple (`web.push.apple.com`) **sem precisar pagar a conta Apple Developer ($99/ano)** nem gerar certificados `.p8` no portal da Apple! Em Rust, existem crates leves como `web-push` para assinar VAPID diretamente no `sentinel-daemon`.

### C. Contrato do AuthProxy para Servir o Agent Sentinel como PWA
Conforme as regras oficiais do AuthProxy nesta VPS (`proxy-rules`):
1. **Base path em tempo de build:** `VITE_BASE_PATH=/apps/sentinel/` — todos os assets, `manifest.webmanifest`, ícones, chamadas `/api/*` e WebSockets (`/ws`, `/ws/terminals/{id}`) derivam de `import.meta.env.BASE_URL` (em vez de hardcodar `/api` na raiz, que bateria na API do próprio AuthProxy!).
2. **Service Worker com escopo isolado:** `navigator.serviceWorker.register(`${base}sw.js`, { scope: base })` — nunca em `/sw.js` na raiz para não colidir com outros apps do AuthProxy.
3. **Autenticação zero-fricção via `X-Proxy-Identity`:**
   - O AuthProxy remove qualquer header falsificado e injeta `X-Proxy-Identity: Bearer <JWT>` (assinado com Ed25519) tanto nas requisições HTTP quanto no **upgrade de WebSocket**.
   - O `sentinel-daemon` pode validar esse JWT contra `/home/user/apps/auth-proxy/jwks.json` (`alg == "EdDSA"`, `aud == "sentinel"`, `role == "owner"`), eliminando a necessidade de colar `?token=...` na URL do celular!
   - Mantemos o `--token` Bearer em paralelo para acesso direto (desktop/Tauri/CLI).
4. **AuthProxy Chrome (`chrome: false` opcional):** Como o Agent Sentinel terá sua própria navegação mobile (bottom bar / drawer), dá para avaliar deixar o padrão ou usar `chrome: false` caso o botão flutuante do AuthProxy sobreponha o composer do chat no iPhone.

### D. O Que Muda na UI para Ficar Excelente no Celular (vs. Rex / Terminal)
Usar o `agy` via chat estruturado no celular é **infinitamente superior** a um terminal SSH de 45 colunas porque:
- **Texto fluido e Markdown real:** sem quebra de linha quebrada ou scroll horizontal de TUI.
- **Tool calls recolhíveis:** você vê um chip compacto (`edit_file · server.rs · completed`) e só expande o JSON/output se quiser.
- **Aprovações com 1 toque:** banner fixo ou bottom-sheet com botões grandes (**Allow Once / Allow Always / Deny**) — nada de digitar teclas em tela pequena.
- **Composer pensado para iPhone:** `100dvh` + listener em `window.visualViewport` + `pb-[env(safe-area-inset-bottom)]`, botão **Enviar** grande (sem depender de `Ctrl+Enter`), botão **Cancelar Turno**, e troca rápida de agente/modo (`ask | auto_edit | auto_all`).
- **Layout responsivo mobile (`< md`):**
  - Sidebar fixa de `w-72` vira um **drawer/lista em tela cheia** (lista de sessões → toca na sessão → abre o chat com botão `← Sessões`).
  - Navegação superior com 7 itens vira **Bottom Tab Bar** limpa (`Sessões`, `PRs`, `Diff`, `Mais`) com badge de aprovações pendentes.
  - `DiffViewer` força modo **Unified** em telas estreitas (`< 768px`) e mostra seletor de arquivo em dropdown/drawer.
  - Terminal `libghostty-vt` fica recolhido por padrão no mobile, mas acessível sob demanda quando você realmente quiser um shell rápido.

### E. Quando (e Como) Adicionar o App Tauri v2 iOS Depois
Se depois de usar o PWA no dia a dia você sentir falta de um app nativo no iPhone:
1. Em `crates/desktop`, separar o comportamento desktop vs. mobile usando `#[cfg(not(mobile))]`:
   - No **Desktop**, o Tauri continua subindo o `sentinel-daemon` local via `setsid`.
   - No **iOS (`#[cfg(mobile)]`)**, o Tauri **não** spawna daemon local — ele abre diretamente como **thin client** apontando para a URL HTTPS da `my-server` (`https://my-server.my-tailnet.ts.net:8448/apps/sentinel/` ou endpoint configurado) salva em armazenamento seguro.
2. Como a conexão usa Tailscale HTTPS válido, não precisa nem desabilitar ATS (`NSAllowsArbitraryLoads`).
3. Requer um Mac com Xcode (`cargo tauri ios init && cargo tauri ios build`) e idealmente conta Apple Developer ($99/ano) para não ter que reassinar a cada 7 dias.

---

## 4. Plano Sugerido de Implementação (Se Você Aprovar)

Uma entrega enxuta em **1 sprint focada** colocaria o Agent Sentinel rodando no seu iPhone como PWA nativo via AuthProxy:

1. **Daemon & AuthProxy Integration (Rust):**
   - `--static-dir <path>` no `sentinel-daemon` (`tower_http::services::ServeDir` com fallback para `index.html`) para servir a UI + `/api/*` + `/ws` em um único processo loopback (`127.0.0.1:47821`).
   - Validação opcional de `X-Proxy-Identity` via `/home/user/apps/auth-proxy/jwks.json` (`--proxy-jwks`, `--proxy-aud sentinel`, exigindo `role == "owner"`).
   - Serviço `systemd` user/host na VPS + entrada `slug: sentinel` (`admin_only: true`) em `/home/user/apps/auth-proxy/apps.yaml`.
2. **Base-Path & PWA (SolidJS 2.0):**
   - `VITE_BASE_PATH` em `vite.config.ts` e prefixação automática em `src/lib/api.ts` (HTTP + WS derivados de `import.meta.env.BASE_URL`).
   - `manifest.webmanifest`, ícones `192/512`, meta tags iOS (`viewport-fit=cover`, `apple-mobile-web-app-capable`), e Service Worker `sw.js` com escopo `/apps/sentinel/`.
   - Reconexão imediata de WS no evento `visibilitychange` (essencial para acordar do sleep do iPhone).
3. **UX Mobile-First (SolidJS 2.0):**
   - Layout responsivo em `App.tsx` (Bottom Tab Bar no mobile) e `SessionsView.tsx` (navegação lista ↔ chat sem sidebar fixa de `w-72`, composer mobile com `100dvh`/`visualViewport` e botões grandes de aprovação).
   - `DiffViewer.tsx` adaptado para tela estreita (Unified por padrão + seletor de arquivo colapsável).
4. **Web Push (iOS 16.4+ VAPID):**
   - Endpoints `GET /api/push/vapid-key`, `POST /api/push/subscribe`, `DELETE /api/push/subscribe` no daemon + envio automático em `approval_requested`, `turn_finished` e alertas de PR.

---

## Fontes Primárias Consultadas
- **Tauri v2 Official Docs** (`v2.tauri.app`) — Requisitos de build iOS (macOS + Xcode), assinatura de código, `Info.plist` merge, plugins mobile (`tauri-plugin-notification`), COOP/COEP para WebAssembly.
- **WebKit / Apple Developer Docs** (`webkit.org`, `developer.apple.com`) — Web Push para Home Screen Web Apps no iOS 16.4+, requisitos de `display: standalone`, gesto do usuário, proibição de push silencioso, rate-limit de JWT VAPID (1h), expiração de provisioning gratuito (7 dias) e TestFlight (90 dias).
- **AuthProxy App Rules (`my-server`)** — Contrato de base-path `/apps/<slug>/`, `admin_only: true` na porta `8448`, `X-Proxy-Identity` (Ed25519 JWT + `/home/user/apps/auth-proxy/jwks.json`) e escopo de Service Worker.
