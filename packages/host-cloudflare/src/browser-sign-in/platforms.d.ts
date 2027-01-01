// Better Auth names the databases of two other runtimes in the union of
// stores it accepts. Neither is available to this Worker. Keep those arms
// uninhabitable and check the Kysely dialect and the library's declarations.
declare module "bun:sqlite" {
  export type Database = never;
}

declare module "node:sqlite" {
  export type DatabaseSync = never;
}

// The optional Node request context has no constructor here. The Worker
// gives each call its own instance and passes its state explicitly.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    private constructor();
    getStore(): T | undefined;
  }
}

// The plugin names this browser dictionary in its server options. The
// Worker sends only these two requirements and has no DOM library.
interface AuthenticatorSelectionCriteria {
  readonly residentKey: "required";
  readonly userVerification: "required";
}
