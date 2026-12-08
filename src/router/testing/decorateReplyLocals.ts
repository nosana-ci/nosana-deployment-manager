import type { FastifyInstance, FastifyReply } from "fastify";

type ReplyLocals = FastifyReply["locals"];

/** A route test's fakes for the collections its handler touches; the rest stay absent. */
export type FakeCollections = Partial<Record<keyof ReplyLocals["db"], unknown>>;

/**
 * Decorate `reply.locals` the way the router does, over a test's fake
 * collections, so a handler runs against them unchanged. Only test code calls
 * this: the build leaves `testing/` folders out.
 */
export function decorateReplyLocals(server: FastifyInstance, db: FakeCollections): void {
  const initial = () => ({ db }) as unknown as ReplyLocals;
  server.decorateReply("locals", {
    getter() {
      this._locals ??= initial();
      return this._locals as ReplyLocals;
    },
    setter(value: Partial<ReplyLocals>) {
      this._locals ??= initial();
      Object.assign(this._locals, value);
    },
  });
}
