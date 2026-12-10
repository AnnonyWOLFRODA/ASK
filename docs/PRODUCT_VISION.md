# Vision Produit & Roadmap Stratégique — COCRUTV
*Plateforme de supervision, d'observabilité et de coordination unifiée pour assistants de développement IA*

---

## 1. Présentation Générale du Projet

**COCRUTV** (`claude-opencode-usage-tracker`) est né d'un besoin concret : surveiller en temps réel la consommation, les quotas et les fenêtres glissantes des assistants de programmation IA (Claude Pro/Max, OpenAI Codex, OpenCode Go). 

Alors que le flux de travail des développeurs modernes se transforme rapidement vers un modèle **multi-agents et multi-fournisseurs**, les développeurs se retrouvent confrontés à une fragmentation critique :
- Multiplicité des abonnements, des modèles de facturation et des politiques de limitation (fenêtres courtes de 5 heures, quotas hebdomadaires, crédits prépayés, plafonds de dépenses).
- Absence de visibilité consolidée sur la disponibilité immédiate de chaque outil au sein de l'environnement de développement (IDE).
- Risque de collisions de code et de conflits d'édition lorsque plusieurs agents (ex. Claude Code en CLI, Codex dans l'éditeur, OpenCode sur un second espace de travail) travaillent simultanément sur le même projet.
- Perte de contexte et gaspillage de jetons coûteux lors de la transmission de tâches entre assistants.

### Évolution de la Vision

COCRUTV évolue d'un **moniteur de quotas dans la barre d'état VS Code** vers une véritable **tour de contrôle, d'observabilité et de coordination multi-agents**.

```
┌────────────────────────────────────────────────────────────────────────┐
│                          VISION COCRUTV                                │
│                                                                        │
│   [ Suivi des Quotas ]       [ Coordination ]       [ Supervision ]   │
│   Claude · Codex · Copilot   Locks · Contexte       VS Code · CLI     │
│   Routatic · Kimi · DeepSeek  Kanban Sync            Android & Widget │
│                                                                        │
│                    ▲                    ▲                              │
│                    └─────────┬──────────┘                              │
│                              │ Protocole Ouvert                        │
│                              ▼                                         │
│                    ┌──────────────────┐                                │
│                    │   Serveur MCP    │                                │
│                    │  COCRUTV Core    │                                │
│                    └──────────────────┘                                │
└────────────────────────────────────────────────────────────────────────┘
```

Le projet ne vise **ni à remplacer les agents d'exécution** (Claude Code, Codex, OpenCode conservent leur autonomie et leurs spécificités), **ni à réinventer les outils de gestion de projet** (Linear, Jira, GitHub Projects, Notion). Il s'insère comme une **couche d'interconnexion neutre, non intrusive et universelle**.

---

## 2. Principes Directeurs

1. **Non-substitution des agents** : Ne pas chercher à réécrire un énième agent de code. COCRUTV s'interface avec les outils officiels ou communautaires existants et améliore leur cohabitation.
2. **Priorité aux données authentiques et vérifiables** : Ne jamais inventer d'indicateurs artificiels. Si un fournisseur n'expose pas de métrique de reset ou de volume de requêtes, le signaler explicitement plutôt que d'extrapoler.
3. **Respect de l'outillage existant** : Ne pas concurrencer les gestionnaires de projet (GitHub Projects, Linear, Notion, Jira, Trello) ; s'y connecter via des connecteurs modulaires et des passerelles ouvertes (notamment MCP).
4. **Coordination invisible et automatique** : Réduire la friction humaine. Les verrous de sessions partagées, la détection des collisions et les alertes d'épuisement doivent fonctionner de manière proactive et silencieuse.
5. **Économie de contexte et maîtrise des coûts** : Aider les modèles payants à consommer moins de jetons grâce à la consolidation de métriques locales, aux caches d'état et à l'assistance optionnelle d'un LLM local léger.
6. **Architecture ouverte et multi-environnements** : Offrir la même fiabilité sur Windows, Linux et macOS, utilisable depuis VS Code, un terminal CLI headless, ou une application mobile Android synchronisée.
7. **Souveraineté des données et minimalisme cloud** : Privilégier le fonctionnement local direct ou auto-hébergé. Aucune dépendance obligatoire à un service SaaS propriétaire tiers pour superviser ses propres agents locaux.

---

## 3. Inventaire des Fonctionnalités

### 3.1. Tableau Synthétique de Maturité

Les fonctionnalités sont classées selon quatre états stricts :
- **Existant** : Implémenté, fonctionnel et validé dans le code actuel.
- **Partiel** : Partiellement implémenté ou nécessitant une généralisation architecturale.
- **Prévu** : Planifié dans la feuille de route avec conception technique établie.
- **Exploratoire** : Sujet de recherche et développement nécessitant expérimentations préalables.

| Domaine | Fonctionnalité | État | Composants Concernés | Priorité |
|---|---|---|---|:---:|
| **Quotas** | Détection automatique Claude Code (OAuth / `.credentials.json`) | **Existant** | `ClaudeProvider` | P0 |
| **Quotas** | Détection automatique OpenAI Codex (CLI / App-Server stdio RPC) | **Existant** | `CodexProvider` | P0 |
| **Quotas** | Détection automatique OpenCode Go / routatic (`data.db` SQLite) | **Existant** | `RoutaticProvider` | P0 |
| **Quotas** | Lecture SQLite native haute performance (`node:sqlite` DatabaseSync) | **Existant** | `RoutaticProvider` | P0 |
| **Quotas** | Support multi-devises (€, $, £) & plan d'abonnement Claude/Codex | **Existant** | Providers, UI | P1 |
| **Quotas** | Intégration GitHub Copilot (Telemetry & Quotas Premium) | **Prévu** | `CopilotProvider` | P1 |
| **Quotas** | Intégration directe des APIs Kimi, MiniMax, GLM, Qwen, DeepSeek | **Prévu** | `GenericOpenAIProvider` | P2 |
| **VS Code** | Barre d'état dynamique (Moyenne, Max, Per-Provider) | **Existant** | `StatusBarManager` | P0 |
| **VS Code** | Panneau Webview Popover (Graphiques, Tabs, Toggles, Mappings) | **Existant** | `UsagePanel` | P0 |
| **VS Code** | Synchronisation réactive bidirectionnelle des paramètres | **Existant** | `config.ts`, `extension.ts` | P0 |
| **VS Code** | Association du quota au Workspace et Projet Git actif | **Prévu** | `WorkspaceContextManager` | P1 |
| **Multi-Agents** | Détection d'agents concurrents sur le même Workspace | **Prévu** | `AgentCoordinator` | P0 |
| **Multi-Agents** | Verrouillage automatique de session (Anti-collision, debounce 300ms) | **Prévu** | `SessionLockEngine` | P0 |
| **MCP** | Serveur MCP COCRUTV (exposition quotas, verrous, tâches) | **Prévu** | `McpServerModule` | P0 |
| **MCP** | Client / Intégrateur MCP pour serveurs de contexte tiers | **Prévu** | `McpClientModule` | P1 |
| **Kanban** | Connecteur fichier local `kanban.md` & CLI kanban | **Prévu** | `LocalKanbanConnector` | P1 |
| **Kanban** | Connecteurs distants (GitHub Projects, Linear, Notion, Jira) | **Prévu** | `RemoteKanbanConnectors` | P2 |
| **Graphe** | Graphe de contexte unifié (Projet ↔ Session ↔ Agent ↔ Task) | **Prévu** | `ProjectGraphStore` | P2 |
| **Mobile** | Application Android de supervision (Flutter ou Kotlin natif) | **Prévu** | `cocrutv-mobile` | P2 |
| **Mobile** | Widgets Android de suivi en temps réel | **Prévu** | `cocrutv-mobile-widget` | P2 |
| **Alertes** | Notifications push mobiles & desktop (seuils, fin de tâche, blocage) | **Prévu** | `NotificationHub` | P1 |
| **IA Locale** | Intégration optionnelle d'un LLM local léger (4B–8B via MCP) | **Exploratoire** | `LocalLlmBridge` | P3 |
| **Observabilité**| Benchmark de productivité et ratios coût/succès par modèle | **Exploratoire** | `MetricsAggregator` | P3 |

---

## 4. Analyse Détaillée des Domaines Fonctionnels

### 4.1. Suivi Unifié des Quotas et Fournisseurs IA

#### État Actuel (Existant)
- **Claude (Anthropic)** : Détection sans intervention via `~/.claude/.credentials.json` (ou Keychain macOS). Lecture directe de l'endpoint d'usage officiel OAuth (`/api/oauth/usage`). Extraction de la fenêtre glissante de 5 heures, du quota hebdomadaire 7 jours, des plafonds spécifiques par modèle (Sonnet, Opus, Apps), de la ventilation d'usage sur 7 jours (Claude Code vs Web Chat), du tier d'accès et du type de plan (`Pro`, `Max`). Gestion dynamique des devises des crédits additionnels.
- **OpenAI Codex** : Pilotage stdio du protocole JSON-RPC de `codex app-server` (`account/rateLimits/read` et `account/usage/read`). Contourne les restrictions bot/Cloudflare bloquant les appels HTTPS directs. Détection des fenêtres de limitation (ex. 5 heures, hebdomadaire), du type de plan (`Plus`, etc.), du compteur de tokens cumulés (lifetime), des tokens journaliers et des séries d'utilisation (streaks). Résolution automatique des binaires à travers les répertoires d'extensions d'éditeurs (VS Code, Cursor, Windsurf, Antigravity, Trae).
- **OpenCode (routatic)** : Lecture SQLite ultra-rapide en mémoire sans dépendance externe sur Node 22+ (`node:sqlite` `DatabaseSync`), avec fallback transparent vers la CLI `sqlite3` ou Python. Découverte multi-plateforme des bases de données (`%LOCALAPPDATA%`, macOS Application Support, Linux XDG). Calcul précis des dépenses avec facteur de cache (15%) et tarification normalisée sur une vaste gamme de modèles (GLM, Kimi, DeepSeek, MiniMax, Qwen, GPT-4o, Claude 3.5/3.7). Métriques de performance p50/p90/p99 sur 24 heures glissantes.
- **Barre d'état VS Code** : Agrégation configurable (`average`, `max`, `perProvider`), gestion des seuils visuels d'alerte (vert, orange, rouge), calcul de compte à rebours basé sur la réinitialisation future la plus proche, format d'horloge 12h/24h/auto, tooltip riche multi-lignes.
- **Panneau Popover Interactif** : Interface Webview complète avec onglets persistants, graphiques de progression par fenêtre, statut de détection, commutateurs d'activation/désactivation de fournisseurs, tableau d'équivalence de modèles (Claude ↔ OpenCode) éditable avec ajout/suppression, et raccourci vers les paramètres.

#### Fonctionnalités Souhaitées & Évolutions
1. **GitHub Copilot** :
   - Intégrer un `CopilotProvider` inspectant les jetons de session GitHub Copilot stockés dans les trousseaux d'accès ou les configurations d'extension pour remonter les quotas d'appels aux modèles premium (GPT-4o, Claude 3.5/3.7 Sonnet, o1) et les allocations de requêtes d'entreprise.
2. **Fournisseurs d'APIs Directes (Kimi, DeepSeek, MiniMax, GLM, Qwen)** :
   - Développer un fournisseur générique compatible OpenAPI/OpenAI interrogeant les endpoints de solde (balance) ou de consommation pour les clés d'API configurées par l'utilisateur, tout en distinguant clairement les données réelles fournies par les API des calculs locaux basés sur les logs.
3. **Prévisions de consommation et alertes prédictives** :
   - Analyser le taux horaire de consommation pour estimer l'heure d'épuisement d'un quota avant qu'il n'atteigne le seuil d'erreur (60% / 80%).

---

### 4.2. Supervision et Coordination Multi-Agents

#### Contexte & Problématique
Dans les flux de travail actuels, il est fréquent qu'un développeur exécute simultanément :
1. **Claude Code** dans un terminal dédié pour une refonte globale.
2. **Codex / ChatGPT** dans l'IDE pour de l'auto-complétion ou une génération de snippet.
3. **OpenCode Go** dans un autre espace de travail pour exécuter des tests ou documenter du code.

Sans coordination, ces agents ignorent mutuellement leurs actions. Ils risquent d'écrire en même temps sur les mêmes fichiers, de générer des conflits Git ingérables ou de répéter inutilement des explorations de code déjà effectuées par un autre agent.

```
┌────────────────────────────────────────────────────────────────────────┐
│                   COORDINATION MULTI-AGENTS COCRUTV                   │
│                                                                        │
│   Agent A (Claude Code)           Agent B (Codex)                     │
│         │                               │                              │
│         ▼                               ▼                              │
│   [ Demande de Lock ]             [ Demande de Lock ]                  │
│   src/providers/auth.ts           src/providers/auth.ts                │
│         │                               │                              │
│         ▼                               │                              │
│   ┌────────────────────────────────┐    │                              │
│   │   COCRUTV Session Lock Engine   │◄───┘                              │
│   │   - Debounce 300-350ms         │    Accès refusé / En attente      │
│   │   - Lease expiring (TTL 10s)   │    "Verrouillé par Claude Code"   │
│   │   - Fencing token #42          │                                   │
│   └────────────────────────────────┘                                   │
│         │                                                              │
│         ▼                                                              │
│   Écriture autorisée                                                   │
└────────────────────────────────────────────────────────────────────────┘
```

#### Fonctionnalités Prévues
1. **Registre des Agents Actifs** :
   - Découverte des processus agents locaux (détection de `claude`, `codex`, `routatic-proxy`, etc.) avec identification de leur PID, de leur répertoire de travail (CWD) et de leur espace de travail associé.
2. **Identification des Tâches et Suivi de Statut** :
   - Tableau de bord en temps réel affichant l'état de chaque agent : *En réflexion*, *En exécution d'outil*, *En attente de validation utilisateur*, *Bloqué*, *Terminé*.
3. **Partage d'Historique et Constats** :
   - Centralisation des résultats d'exécution, des résumés d'analyse de fichiers et des rapports de tests dans un magasin partagé local, consultable par les autres agents pour éviter les doubles analyses.

---

### 4.3. Verrouillage Automatique des Sessions et Anti-Collision

#### Objectif
Empêcher que deux agents ne modifient simultanément les mêmes fichiers ou ne réalisent des opérations Git contradictoires.

#### Spécifications Techniques du Mécanisme de Verrou
- **Debounce Adaptatif (300 ms à 350 ms)** :
  - Lorsqu'un agent commence à interagir avec une session ou une ressource, un verrou temporaire est posé après une période de temporisation (debounce) comprise entre 300 et 350 ms. Ce léger jitter évite les courses critiques (race conditions) si deux agents démarrent à la même milliseconde.
- **Principe de Bail avec Expiration (Lease & Heartbeat)** :
  - Les verrous ne sont jamais permanents. Un agent détenteur d'un verrou dispose d'un bail court (ex. 10 à 30 secondes), renouvelé périodiquement par un signal de pulsation (heartbeat). Si un agent plante ou est interrompu, le verrou expire automatiquement sans intervention manuelle.
- **Jeton d'Escrime (Fencing Tokens)** :
  - Attribution d'un numéro d'ordre incrémental strict à chaque prise de verrou. Toute opération arrivant avec un jeton obsolète est rejetée par le système de fichiers ou le contrôleur de session.
- **Identification du Détenteur** :
  - Tout verrou porte l'identifiant clair de l'agent détenteur (ex. `Claude-Code#12480 (Workspace: COCRUTV)`), visible dans la barre d'état et sur l'application mobile.
- **Libération Propre & Forçage Manuel** :
  - Libération immédiate dès la fin de l'opération critique, avec possibilité pour le développeur de forcer la libération d'un verrou bloqué via la commande VS Code `Usage: Release All Locks`.

---

### 4.4. Intégration MCP (Model Context Protocol)

COCRUTV doit exploiter le protocole ouvert **MCP** sous deux angles complémentaires :

```
┌────────────────────────────────────────────────────────────────────────┐
│                        INTÉGRATION MCP COCRUTV                         │
│                                                                        │
│   ASSISTANTS IA                           OUTILS TIERS GESTION PROJET │
│   Claude Code · Codex · OpenCode          Linear · GitHub · Notion    │
│            │                                         ▲                │
│            ▼ (MCP Client)                            │ (MCP Server)   │
│   ┌──────────────────────────────────────────────────────────────┐    │
│   │                       COCRUTV CORE                           │    │
│   │                                                              │    │
│   │  [ EN TANT QUE SERVEUR MCP ]     [ EN TANT QUE CLIENT MCP ]  │    │
│   │  - get_quotas_status             - linear_mcp_client         │    │
│   │  - acquire_session_lock          - github_mcp_client         │    │
│   │  - release_session_lock          - notion_mcp_client         │    │
│   │  - get_active_tasks                                          │    │
│   │  - post_agent_result                                         │    │
│   └──────────────────────────────────────────────────────────────┘    │
└────────────────────────────────────────────────────────────────────────┘
```

#### 1. COCRUTV en tant que Serveur MCP
Exposer une suite d'outils et de ressources standardisés accessibles à n'importe quel assistant compatible MCP :
- `cocrutv/get_quotas` : Permet à un agent de vérifier si son propre quota ou celui d'un modèle alternatif est suffisant avant de lancer une grosse tâche.
- `cocrutv/acquire_lock(path, reason)` : Permet à un agent de réserver formellement un fichier ou un module avant modification.
- `cocrutv/release_lock(path)` : Libère la ressource après validation ou échec.
- `cocrutv/get_project_context(query)` : Récupère les résumés et découvertes récents partagés par d'autres agents sur le même workspace.
- `cocrutv/report_status(status, progress, error)` : Signale l'état actuel de l'agent pour affichage sur le tableau de bord et l'application mobile.

#### 2. COCRUTV en tant que Client et Intégrateur MCP
- Se connecter aux serveurs MCP existants (ex. serveurs MCP GitHub, Linear, Notion, PostgreSQL) pour récupérer directement les contextes métier et les tickets sans devoir coder des intégrations d'API propriétaires complexes.

---

### 4.5. Intégrations Kanban et Gestion de Projets

#### Règle Fondamentale
COCRUTV ne stocke pas de doublons et **ne concurrence aucun outil de gestion de projet**. Il agit comme un pont de synchronisation entre le code produit par les agents et l'état des tickets.

#### Fournisseurs Pris en Charge (Connecteurs Modulaires)
1. **Fichiers Locaux `kanban.md`** :
   - Support natif d'un fichier Markdown structuré dans le dépôt (format Obsidian Kanban, Frontmatter YAML ou listes standard `- [ ]`).
   - Idéal pour les projets individuels, le mode hors ligne ou sans configuration cloud.
2. **GitHub Projects & Issues** :
   - Synchronisation automatique avec l'API GitHub CLI (`gh`) ou GraphQL : lecture des colonnes (Todo, In Progress, In Review, Done), assignation d'un ticket à un commit d'agent.
3. **Linear & Notion** :
   - Connecteurs légers via clés d'API ou serveurs MCP partenaires officiels.
4. **Outils Kanban CLI existants** :
   - Intégration transparente avec des outils CLI éprouvés (ex. `plannr`, `taskwarrior`, `kaban`) via adaptateur d'E/S sans rien réinventer.

#### Fonctionnalités Clés
- **Assignation Tâche ↔ Agent** : Associer l'exécution d'un agent à l'ID d'un ticket (ex. `COCRU-42`).
- **Mise à Jour de Statut Automatique** : Passer un ticket à *In Review* dès qu'un agent a rédigé le code et fait passer les tests unitaires.
- **Rapport de Synthèse Automatique** : Publier un résumé concis des modifications et des fichiers modifiés en commentaire du ticket externe.

---

### 4.6. Graphe de Contexte de Projet

Pour comprendre l'état complet du développement, COCRUTV définit un modèle relationnel unifié reliant les artefacts techniques et humains :

```mermaid
graph TD
    Project["Projet / Repository"] --> Workspace["Espace de Travail"]
    Workspace --> Session["Session de Développement"]
    Session --> Agent["Agent IA (Claude / Codex / OpenCode)"]
    Session --> Lock["Verrou Actif (File / Module)"]
    Agent --> Task["Tâche / Issue (Kanban)"]
    Task --> Commit["Commit / Diff Git"]
    Task --> TestResult["Résultats des Tests"]
    Agent --> QuotaUsage["Consommation Quota / Tokens"]
```

Ce modèle permet de répondre instantanément à des questions transverses :
- *Quel agent a introduit cette régression de test ?*
- *Combien de tokens ont été nécessaires pour clore l'issue #12 ?*
- *Quel assistant est actuellement disponible pour prendre le ticket suivant ?*

---

### 4.7. Petit LLM Local et Optimisation du Contexte (Exploratoire)

#### Rôle et Périmètre
L'intégration d'un petit modèle open-source (4B à 8B paramètres, ex. Qwen 2.5 Coder 7B, Llama 3.2 3B, DeepSeek R1 Distill 7B) exécuté localement (via Ollama, llama.cpp ou ONNX Runtime).
- **Ce qu'il N'EST PAS** : Il n'est pas le coordinateur principal ni le générateur de code complexe du projet.
- **Ce qu'IL EST** : Un assistant d'infrastructure spécialisé, callable via MCP par COCRUTV ou les grands agents payants :
  1. **Synthèse de logs d'erreur volumineux** : Réduire un stack trace de 5 000 lignes à un diagnostic de 5 lignes avant de l'injecter dans le prompt de Claude 3.7.
  2. **Résumé de diffs Git préliminaires** : Produire une synthèse rapide des changements pour la transmission de contexte entre deux agents.
  3. **Classification de sévérité des blocages** : Déterminer si une notification mobile urgente doit être levée.
  4. **Économie massive de jetons payants** : Réduire de 40% à 70% le volume de données brutes envoyées aux API cloud à tarification élevée.

---

### 4.8. Application Mobile Android & Widgets

#### Objectif
Permettre au développeur de s'éloigner de sa station de travail tout en gardant une visibilité et un contrôle complets sur les sessions longues d'agents IA (ex. refactorisations lourdes, suites de tests longues).

```
┌──────────────────────────────────────┐
│  COCRUTV Mobile (Supervision)        │
│                                      │
│  [●] Claude Pro    5h: 92% (reset 1h)│
│  [●] Codex Plus    7d: 18%           │
│  [○] OpenCode      $1.20 / $12       │
│ ──────────────────────────────────── │
│  AGENTS ACTIFS (2)                   │
│  ▶ Claude Code: "Refactor auth"      │
│    Workspace: COCRUTV · Lock: auth.ts│
│    Status: Running tests (Step 4/6)  │
│                                      │
│  ⏸ Codex CLI: "Add unit tests"       │
│    Waiting for user confirmation     │
│    [ Valider ]     [ Arrêter ]       │
│ ──────────────────────────────────── │
│  KANBAN (Sprint 3)                   │
│  ✔ COCRU-18: Native SQLite support   │
│  ⏳ COCRU-19: Push Notifications     │
└──────────────────────────────────────┘
```

#### Fonctionnalités de l'Application Mobile
1. **Supervision Temps Réel** :
   - Jauge circulaire ou linéaire de consommation pour chaque fournisseur connecté.
   - Compte à rebours avant la prochaine réinitialisation de quota.
   - Liste des agents actifs, de leur tâche actuelle et de leur progression.
2. **Gestion des Alertes & Notifications Push** :
   - Réception d'alertes instantanées (quota presque épuisé, tâche achevée, agent bloqué demandant une confirmation, conflit de verrou).
   - Réglage fin des préférences (ne pas notifier pour les avertissements mineurs, mode silencieux la nuit).
3. **Actions Distantes Sécurisées** :
   - Possibilité de répondre à une invite bloquante d'un agent (*Approuver / Rejeter*).
   - Possibilité de stopper ou mettre en pause un agent en boucle infinie consommant du quota de manière imprévue.
4. **Widgets Android Dédiés** :
   - **Widget Quotas (2x1 / 4x1)** : Affichage direct sur l'écran d'accueil du pourcentage restant pour Claude et Codex avec heure du prochain reset.
   - **Widget Agents & Tâches (4x2)** : Aperçu de l'agent en cours d'exécution, de son statut et bouton d'action rapide pour rafraîchir ou suspendre.

---

## 5. Architecture Système & Composants

L'architecture technique est structurée en modules découplés, garantissant une séparation stricte des responsabilités :

```
┌────────────────────────────────────────────────────────────────────────┐
│                      ARCHITECTURE GLOBALE COCRUTV                      │
│                                                                        │
│   CLIENTS & INTERFACES                                                 │
│   ┌────────────────────┐  ┌──────────────────┐  ┌──────────────────┐   │
│   │ Extension VS Code  │  │ CLI Headless     │  │ App Android      │   │
│   │ (Barre / Webview)  │  │ (Terminal / TUI) │  │ (Supervision/Push│   │
│   └─────────┬──────────┘  └────────┬─────────┘  └────────┬─────────┘   │
│             │                      │                     │             │
│             ▼                      ▼                     ▼             │
│   ┌────────────────────────────────────────────────────────────────┐   │
│   │                     COCRUTV CORE DAEMON                        │   │
│   │                                                                │   │
│   │  ┌──────────────────────┐  ┌────────────────────────────────┐  │   │
│   │  │ Provider Engine      │  │ Agent & Session Coordinator    │  │   │
│   │  │ - Claude, Codex, etc.│  │ - Concurrency & Lock Engine   │  │   │
│   │  └──────────────────────┘  └────────────────────────────────┘  │   │
│   │  ┌──────────────────────┐  ┌────────────────────────────────┐  │   │
│   │  │ Storage & Cache      │  │ MCP Host & Server Layer        │  │   │
│   │  │ - SQLite / State.json│  │ - Tool endpoints, resources    │  │   │
│   │  └──────────────────────┘  └────────────────────────────────┘  │   │
│   │  ┌──────────────────────┐  ┌────────────────────────────────┐  │   │
│   │  │ Kanban Sync Hub      │  │ Notification Dispatcher        │  │   │
│   │  │ - Local md, GitHub...│  │ - Desktop, Local Push, Relais  │  │   │
│   │  └──────────────────────┘  └────────────────────────────────┘  │   │
│   └────────────────────────────────────────────────────────────────┘   │
│                                    │                                   │
│                                    ▼                                   │
│   FOURNISSEURS ET SYSTÈMES LOCAUX                                      │
│   ┌────────────────┐  ┌────────────────┐  ┌────────────────────────┐   │
│   │ Claude Code    │  │ OpenAI Codex   │  │ OpenCode / routatic    │   │
│   │ (.credentials) │  │ (App-Server)   │  │ (data.db SQLite)       │   │
│   └────────────────┘  └────────────────┘  └────────────────────────┘   │
└────────────────────────────────────────────────────────────────────────┘
```

### Description des Composants Architecturaux
1. **COCRUTV Core (Moteur / Démon)** :
   - Processus autonome ou intégré (in-process sous VS Code) orchestrant la collecte, le calcul des métriques et le maintien de la table des verrous.
   - Maintient un état immuable synchronisé entre les différents clients.
2. **Provider Engine** :
   - Module de connecteurs pluggables implémentant l'interface commune `UsageProvider`.
   - Garantit une isolation totale : l'échec ou la lenteur d'un provider n'impacte jamais les autres.
3. **Session Lock Engine** :
   - Gestionnaire d'exclusion mutuelle locale basé sur des fichiers de verrou atomiques ou des entrées SQLite horodatées avec détection d'interruption et debouncing 300–350 ms.
4. **MCP Layer (Serveur & Client)** :
   - Pont de communication standardisé permettant aux agents d'interroger COCRUTV et à COCRUTV d'interroger les outils externes.
5. **Kanban Sync Hub** :
   - Adaptateur de gestion de projet traduisant les états externes en contexte exploitable pour les agents.
6. **Notification Dispatcher** :
   - Moteur d'acheminement des alertes vers les interfaces locales (notifications VS Code, notifications de bureau OS) et vers le service de notification mobile (via WebSocket chiffré de bout en bout ou serveur de push auto-hébergé type `ntfy`).

---

## 6. Dépendances entre Fonctionnalités

La matrice de dépendance suivante assure une progression technique rigoureuse sans blocages architecturaux :

```mermaid
graph TD
    A["Fournisseurs de Quotas Consolidés (Existant)"] --> B["COCRUTV Core Daemon & CLI"]
    B --> C["Serveur MCP COCRUTV"]
    B --> D["Moteur de Verrouillage & Anti-Collision"]
    C --> E["Coordination Multi-Agents (MCP Tools)"]
    D --> E
    B --> F["Connecteurs Kanban (Local & Distant)"]
    E --> G["Graphe de Contexte de Projet"]
    F --> G
    B --> H["Notification Hub (Desktop & Mobile)"]
    H --> I["Application Android & Widgets"]
    C --> J["Assistant LLM Local (Exploratoire)"]
```

---

## 7. Roadmap Indicative

```
┌────────────────────────────────────────────────────────────────────────┐
│                          ROADMAP STRATÉGIQUE                           │
│                                                                        │
│   PHASE 1 : Socle Quotas & Observabilité IDE            [TERMINÉE]     │
│   PHASE 2 : Démon Core, CLI & Serveur MCP                [Q1 2027]     │
│   PHASE 3 : Anti-Collision & Coordination Multi-Agents  [Q2 2027]     │
│   PHASE 4 : Connecteurs Kanban & Graphe de Contexte      [Q3 2027]     │
│   PHASE 5 : Écosystème Mobile Android & Outils Avancés   [Q4 2027]     │
└────────────────────────────────────────────────────────────────────────┘
```

### Phase 1 : Consolidation du Suivi des Quotas & Observabilité IDE (Terminée)
- [x] Détection multi-fournisseurs indépendante (Claude, Codex, OpenCode/routatic).
- [x] Lecture SQLite native haute performance avec `node:sqlite` et résilience multi-plateforme.
- [x] Barre d'état personnalisable (Average, Max, Per-Provider) avec gestion fine des couleurs et compte à rebours précis.
- [x] Panneau popover Webview interactif avec édition directe des mappings et préservation d'état.
- [x] Suite de tests unitaires complète (45 tests automatisés) et conformité stricte TypeScript/ESLint.

### Phase 2 : COCRUTV Core, CLI Unifié & Serveur MCP
- [ ] Extraction de la logique métier dans un package Core headless partageable entre l'extension et une CLI.
- [ ] Développement d'un outil en ligne de commande (`cocrutv status`, `cocrutv locks`, `cocrutv watch`).
- [ ] Implémentation du serveur MCP officiel COCRUTV exposant les quotas et les sessions actives aux agents.
- [ ] Ajout du connecteur GitHub Copilot.

### Phase 3 : Anti-Collision, Verrouillage Automatique & Coordination
- [ ] Implémentation du moteur de verrouillage avec debounce adaptatif 300-350 ms et baux à expiration courte (Lease).
- [ ] Surveillance des répertoires de travail des agents et alertes de concurrence dans VS Code.
- [ ] Outils MCP de réservation de fichiers (`acquire_lock`, `release_lock`).
- [ ] Système de notifications de bureau locales (Windows / Linux / macOS).

### Phase 4 : Connecteurs Kanban & Graphe de Contexte
- [ ] Intégration du connecteur `kanban.md` local pour le suivi déconnecté.
- [ ] Connecteurs distants GitHub Projects et Linear via MCP et APIs officielles.
- [ ] Modèle relationnel reliant tickets Kanban, sessions d'agents, commits et consommations de tokens.
- [ ] Historique de productivité et calcul du coût réel par ticket résolu.

### Phase 5 : Application Mobile Android & Outils Avancés
- [ ] Développement de l'application Android connectée (supervision, historique, validation d'actions distantes).
- [ ] Création des widgets Android pour l'écran d'accueil.
- [ ] Relais de notifications push chiffrées de bout en bout (via ntfy ou passerelle sécurisée).
- [ ] Expérimentation du pont LLM local léger (4B–8B) pour le pré-traitement de logs et de contextes.

---

## 8. Questions Techniques et Verrous à Résoudre

1. **Sécurité et Transport Mobile ↔ PC Local** :
   - *Problématique* : Comment relier l'application mobile Android au démon COCRUTV local sans contraindre l'utilisateur à ouvrir des ports sur sa box Internet ni dépendre d'un serveur tiers non sécurisé ?
   - *Pistes d'évaluation* : Réseau privé virtuel maillé type Tailscale / WireGuard, tunnel local WebRTC chiffré de bout en bout, ou pont de notification léger auto-hébergé type `ntfy.sh`.
2. **Standardisation du Déclenchement de Verrou entre Outils Hétérogènes** :
   - *Problématique* : Les agents CLI tiers (comme Claude Code) s'exécutent dans leur propre runtime et n'appellent pas nativement le serveur MCP COCRUTV sans y être explicitement instruits.
   - *Pistes d'évaluation* : Fournir une règle d'agent prédéfinie (rule / skill / instruction prompt) incitant l'agent à réserver ses fichiers via MCP, complétée par un système de surveillance du système de fichiers (File Watcher local sur le CWD) capable de détecter les modifications en vol et d'appliquer le debounce 300 ms de manière réactive.
3. **Consistance du Stockage Hors Ligne et Conflits de Synchronisation** :
   - *Problématique* : En cas de coupure réseau ou de mobilité, comment réconcilier l'état des quotas et des tickets modifiés hors ligne ?
   - *Pistes d'évaluation* : Modèle orienté événements (Event Sourcing) basé sur SQLite avec horodatage vectoriel ou résolution basée sur le dernier écrivain avec verrouillage optimiste.
4. **Impact des Évolutions d'APIs Propriétaires Non Documentées** :
   - *Problématique* : Les protocoles de Claude (`/api/oauth/usage`) et Codex (`codex app-server`) ne sont pas des standards W3C et peuvent évoluer d'une version mineure à l'autre.
   - *Pistes d'évaluation* : Maintien d'une suite de sondes automatisées (`probe.ts`), découplage strict des adaptateurs de fournisseurs, et isolation des changements au sein du module `src/providers/`.

---

## 9. Conclusion

COCRUTV possède d'ores et déjà un socle technique solide, fiable et validé pour la collecte et l'affichage des quotas des principaux assistants du marché. En articulant ses évolutions futures autour du protocole **MCP**, du **verrouillage automatique de session**, de la **coordination multi-agents** et d'une **supervision mobile continue**, COCRUTV a vocation à devenir la plateforme de référence pour maîtriser, sécuriser et maximiser l'efficacité du développement assisté par intelligence artificielle.
