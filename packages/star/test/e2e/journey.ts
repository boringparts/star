export type CliJourneyMode = "source" | "packed";

export type CliJourneyCommand = {
  readonly name: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
};

export type CliJourneyResult = {
  readonly commandName: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type CliJourneyContext = {
  readonly mode: CliJourneyMode;
  readonly packageRoot: string;
  readonly workDir: string;
};

export type CliJourneyExec = (
  command: CliJourneyCommand,
) => Promise<CliJourneyResult>;

export type CliJourney = {
  readonly name: string;
  readonly modes: readonly CliJourneyMode[];
  setup(context: CliJourneyContext): Promise<void>;
  execute(options: {
    readonly context: CliJourneyContext;
    readonly exec: CliJourneyExec;
  }): Promise<void>;
  teardown?(context: CliJourneyContext): Promise<void>;
};
