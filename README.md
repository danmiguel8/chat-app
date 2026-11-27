# chat-app

Messagerie temps réel (WebSocket) avec back Node.js/TypeScript, base PostgreSQL et, bientôt, un front Next.js.
Le cœur de messagerie (`packages/`) est conçu pour être réutilisé dans d'autres projets : l'application
hôte (`apps/`) fournit l'authentification, les permissions et la création de conversations par hooks.

```
packages/protocol   contrat partagé client/serveur (schémas Zod)
packages/server     cœur : ChatServer (WebSocket) + PostgresChatStore + migrations
apps/api            application hôte de démonstration (Express)
```

## Démarrer

```bash
npm install
npm run db:up        # PostgreSQL via Docker (crée aussi la base chat_test)
npm test             # tests contre une vraie base
npm run dev          # API + WebSocket sur :8080
```

## Avancement

- [x] Jalon 1 : base de données, conversations (créer, archiver, supprimer pour moi, quitter), tests
- [ ] Jalon 2 : authentification (argon2, JWT en cookie httpOnly, ticket WebSocket)
- [ ] Jalon 3 : front Next.js
- [ ] Jalon 4 : fiabilité (reconnexion, reprise des messages manqués, heartbeat)
- [ ] Jalon 5 : présence, « en train d'écrire », non lus
- [ ] Jalon 6 : Docker complet, CI, documentation d'intégration
