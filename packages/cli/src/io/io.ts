/**
 * What a command reads and writes outside itself, given by the entry point
 * from the process and by a test from its own values, so the commands run
 * in-process in tests with no global touched.
 */
export type Io = {
  /** The arguments after the program's own: the command and its options. */
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reads standard input to its end. Called only when a command needs it. */
  readonly stdin: () => Promise<string>;
  /** Whether standard input is a terminal, which a person would have to end by hand. */
  readonly stdinIsTerminal: boolean;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The user's home folder, under which the state folder sits unless `POLITBURO_HOME` moves it. */
  readonly home: string;
  /** Waits between attempts of one call; a test passes one that does not wait. */
  readonly sleep: (milliseconds: number) => Promise<void>;
};
