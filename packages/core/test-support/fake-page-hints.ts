import type { PageHint, PageHints } from "../src/page-hints/page-hints.ts";

export class FakePageHints implements PageHints {
  readonly #sent: PageHint[] = [];

  changed({ person, kind }: PageHint): Promise<void> {
    this.#sent.push({ person, kind });
    return Promise.resolve();
  }

  get sent(): readonly PageHint[] {
    return this.#sent.map((hint) => ({ ...hint }));
  }
}
