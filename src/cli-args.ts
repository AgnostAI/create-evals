export interface Flags {
  _: string[];
  [k: string]: string | boolean | string[];
}

const BOOLEAN_FLAGS = [
  "all",
  "help",
  "version",
  "full",
  "function",
  "json",
  "precommit",
  "no-consistency",
  "no-baseline",
  "keep",
  "yes",
  "python",
];

/** Parse CLI flags while preserving the legacy `init --python` boolean option. */
export function parseArgs(argv: string[]): Flags {
  const f: Flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h") f.help = true;
    else if (!a.startsWith("--")) f._.push(a);
    else {
      const [name, inline] = a.slice(2).split(/=(.*)/s) as [string, string | undefined];
      if (BOOLEAN_FLAGS.includes(name) && !(name === "python" && f._[0] === "voice-replay")) f[name] = true;
      else f[name] = inline ?? argv[++i] ?? "";
    }
  }
  return f;
}
