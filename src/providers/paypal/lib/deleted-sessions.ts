const MAX_DELETED_SESSIONS = 1000;

interface DeletedSession {
  orderId: string | undefined;
  declined: boolean;
}

export class DeletedSessions {
  private readonly entryBySessionId = new Map<string, DeletedSession>();

  remember(sessionId: string, orderId: string | undefined, declined: boolean): void {
    this.entryBySessionId.delete(sessionId);
    this.entryBySessionId.set(sessionId, { orderId, declined });
    const oldest = this.entryBySessionId.keys().next().value;
    if (this.entryBySessionId.size > MAX_DELETED_SESSIONS && oldest !== undefined) {
      this.entryBySessionId.delete(oldest);
    }
  }

  has(sessionId: string): boolean {
    return this.entryBySessionId.has(sessionId);
  }

  entryOf(sessionId: string): DeletedSession | undefined {
    return this.entryBySessionId.get(sessionId);
  }
}
