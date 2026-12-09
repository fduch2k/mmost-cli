import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

import { z } from 'zod';

/**
 * Settings mmost reads. Each one comes from the environment first and, when the environment does
 * not set it, from the settings file (see resolveEnvFilePath).
 */
export const CONFIG_KEYS = [
  'MATTERMOST_URL',
  'MATTERMOST_TOKEN',
  'MATTERMOST_TEAM_ID',
  'MATTERMOST_TEAM_NAME',
] as const;

type ConfigKey = (typeof CONFIG_KEYS)[number];
type Env = Record<string, string | undefined>;

/** Environment variable that points at the settings file. */
export const ENV_FILE_VAR = 'MMOST_ENV_FILE';

/**
 * Configuration schema for Mattermost CLI
 * @typedef {Object} MattermostConfigSchema
 * @property {string} url - Mattermost instance URL
 * @property {string} token - Mattermost personal access token
 * @property {string} [teamName] - Mattermost team name (MATTERMOST_TEAM_NAME)
 * @property {string} [teamId] - Mattermost team ID (MATTERMOST_TEAM_ID)
 */
const configSchema = z
  .object({
    url: z.string().url('Invalid Mattermost URL (MATTERMOST_URL)'),
    token: z.string().min(1, 'Mattermost token is required (MATTERMOST_TOKEN)'),
    teamName: z.string().optional(),
    teamId: z.string().optional(),
  })
  .refine(data => data.teamName || data.teamId, {
    message:
      'Either team name (MATTERMOST_TEAM_NAME) or team ID (MATTERMOST_TEAM_ID) must be provided',
  });

export type MattermostConfig = z.infer<typeof configSchema>;

/**
 * Path of the settings file: $MMOST_ENV_FILE when set, otherwise
 * ${XDG_CONFIG_HOME:-~/.config}/mmost/.env
 */
export function resolveEnvFilePath(env: Env = process.env): string {
  if (env[ENV_FILE_VAR]) {
    return env[ENV_FILE_VAR] as string;
  }
  const configHome = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');
  return join(configHome, 'mmost', '.env');
}

function unquote(raw: string): string {
  const value = raw.trim();
  const quote = value[0];
  if (quote === "'") {
    const end = value.indexOf("'", 1);
    if (end > 0) {
      return value.slice(1, end);
    }
  }
  if (quote === '"') {
    // Inside double quotes \" and \\ are escapes
    const match = /^"((?:[^"\\]|\\.)*)"/.exec(value);
    if (match) {
      return match[1].replace(/\\(["\\])/g, '$1');
    }
  }
  // Unquoted: a " #" starts a trailing comment
  return value.replace(/\s+#.*$/, '');
}

/**
 * Parse dotenv-style text: KEY=value lines, optional leading `export `, optional single or double
 * quotes around the value, `#` comments. Only mmost's own keys are returned; anything else in the
 * file is ignored.
 */
export function parseEnvFile(content: string): Partial<Record<ConfigKey, string>> {
  const result: Partial<Record<ConfigKey, string>> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!match) {
      continue;
    }
    const key = match[1] as ConfigKey;
    if (CONFIG_KEYS.includes(key)) {
      result[key] = unquote(match[2]);
    }
  }
  return result;
}

type EnvFile = { path: string; found: boolean; values: Partial<Record<ConfigKey, string>> };

function readEnvFile(path: string): EnvFile {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { path, found: false, values: {} };
    }
    throw new Error(`Cannot read mmost settings file ${path}: ${code || 'unknown error'}`);
  }
  return { path, found: true, values: parseEnvFile(content) };
}

function describeSources(file: EnvFile): string {
  const fileState = file.found ? 'read, but incomplete' : 'not found';
  return [
    'Provide the settings in either of two ways:',
    `  1. environment variables ${CONFIG_KEYS.join(', ')};`,
    `  2. KEY=value lines in the settings file ${file.path} (${fileState}).`,
    `     The file path defaults to \${XDG_CONFIG_HOME:-~/.config}/mmost/.env; set ${ENV_FILE_VAR} to use another file.`,
    'Environment variables take precedence over the file. MATTERMOST_URL and MATTERMOST_TOKEN are',
    'required, plus one of MATTERMOST_TEAM_ID or MATTERMOST_TEAM_NAME.',
  ].join('\n');
}

/**
 * Load configuration. Each setting comes from the environment and, when the environment leaves it
 * unset or empty, from the settings file. Values never appear in error messages.
 * @returns Validated configuration object
 */
export function loadConfig(env: Env = process.env): MattermostConfig {
  const file = readEnvFile(resolveEnvFilePath(env));
  const get = (key: ConfigKey) => env[key] || file.values[key] || undefined;

  const result = configSchema.safeParse({
    url: get('MATTERMOST_URL') || '',
    token: get('MATTERMOST_TOKEN') || '',
    teamName: get('MATTERMOST_TEAM_NAME'),
    teamId: get('MATTERMOST_TEAM_ID'),
  });
  if (result.success) {
    return result.data;
  }

  const problems = result.error.issues.map(issue => `  - ${issue.message}`).join('\n');
  throw new Error(
    `Mattermost settings are missing or invalid:\n${problems}\n${describeSources(file)}`,
  );
}
