export function codexLoginHome(home?: string): string;
export function checkCodexLogin(executable: string, home: string): boolean;
export function reflectWithCodex(executable: string, home: string, model: string, input: unknown): Promise<string>;
