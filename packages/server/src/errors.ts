/** Erreur « attendue » : son message peut être montré au client. Tout le reste reste interne. */
export class ChatError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}
