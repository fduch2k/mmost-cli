import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { loadConfig, parseEnvFile, resolveEnvFilePath } from '../config';

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mmost-config-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('loadConfig', () => {
  beforeEach(() => {
    // Clear all environment variables before each test
    delete process.env.MATTERMOST_URL;
    delete process.env.MATTERMOST_TOKEN;
    delete process.env.MATTERMOST_TEAM_NAME;
    delete process.env.MATTERMOST_TEAM_ID;
    // Keep the user's real settings file out of these tests
    process.env.MMOST_ENV_FILE = join(tmp, 'absent.env');
  });

  afterAll(() => {
    delete process.env.MMOST_ENV_FILE;
  });

  it('should load config with team name', () => {
    process.env.MATTERMOST_URL = 'https://example.com';
    process.env.MATTERMOST_TOKEN = 'test-token';
    process.env.MATTERMOST_TEAM_NAME = 'test-team-name';

    const config = loadConfig();
    expect(config).toEqual({
      url: 'https://example.com',
      token: 'test-token',
      teamName: 'test-team-name',
      teamId: undefined,
    });
  });

  it('should load config with team ID', () => {
    process.env.MATTERMOST_URL = 'https://example.com';
    process.env.MATTERMOST_TOKEN = 'test-token';
    process.env.MATTERMOST_TEAM_ID = 'test-team-id';

    const config = loadConfig();
    expect(config).toEqual({
      url: 'https://example.com',
      token: 'test-token',
      teamName: undefined,
      teamId: 'test-team-id',
    });
  });

  it('should load config with both team name and team ID', () => {
    process.env.MATTERMOST_URL = 'https://example.com';
    process.env.MATTERMOST_TOKEN = 'test-token';
    process.env.MATTERMOST_TEAM_NAME = 'test-team-name';
    process.env.MATTERMOST_TEAM_ID = 'test-team-id';

    const config = loadConfig();
    expect(config).toEqual({
      url: 'https://example.com',
      token: 'test-token',
      teamName: 'test-team-name',
      teamId: 'test-team-id',
    });
  });

  it('should throw an error when neither team name nor team ID is provided', () => {
    process.env.MATTERMOST_URL = 'https://example.com';
    process.env.MATTERMOST_TOKEN = 'test-token';

    expect(() => loadConfig()).toThrow(
      'Either team name (MATTERMOST_TEAM_NAME) or team ID (MATTERMOST_TEAM_ID) must be provided',
    );
  });

  it('should throw an error for invalid URL', () => {
    process.env.MATTERMOST_URL = 'invalid-url';
    process.env.MATTERMOST_TOKEN = 'test-token';
    process.env.MATTERMOST_TEAM_NAME = 'test-team-name';

    expect(() => loadConfig()).toThrow();
  });

  it('should throw an error for missing token', () => {
    process.env.MATTERMOST_URL = 'https://example.com';
    process.env.MATTERMOST_TOKEN = '';
    process.env.MATTERMOST_TEAM_NAME = 'test-team-name';

    expect(() => loadConfig()).toThrow();
  });
});

describe('loadConfig with a settings file', () => {
  const writeFile = (path: string, content: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
    return path;
  };

  it('reads settings from the file named by MMOST_ENV_FILE', () => {
    const path = writeFile(
      join(tmp, 'custom.env'),
      'MATTERMOST_URL=https://file.example.com\nMATTERMOST_TOKEN=file-token\nMATTERMOST_TEAM_ID=file-team\n',
    );

    expect(loadConfig({ MMOST_ENV_FILE: path })).toEqual({
      url: 'https://file.example.com',
      token: 'file-token',
      teamName: undefined,
      teamId: 'file-team',
    });
  });

  it('prefers environment variables over the file, per variable', () => {
    const path = writeFile(
      join(tmp, 'custom.env'),
      'MATTERMOST_URL=https://file.example.com\nMATTERMOST_TOKEN=file-token\nMATTERMOST_TEAM_NAME=file-team\n',
    );

    expect(
      loadConfig({ MMOST_ENV_FILE: path, MATTERMOST_TOKEN: 'env-token', MATTERMOST_URL: '' }),
    ).toEqual({
      url: 'https://file.example.com',
      token: 'env-token',
      teamName: 'file-team',
      teamId: undefined,
    });
  });

  it('reads ${XDG_CONFIG_HOME}/mmost/.env by default', () => {
    writeFile(
      join(tmp, 'xdg', 'mmost', '.env'),
      'MATTERMOST_URL=https://xdg.example.com\nMATTERMOST_TOKEN=xdg-token\nMATTERMOST_TEAM_NAME=xdg-team\n',
    );

    expect(loadConfig({ XDG_CONFIG_HOME: join(tmp, 'xdg') }).url).toBe('https://xdg.example.com');
  });

  it('falls back to ~/.config/mmost/.env when XDG_CONFIG_HOME is unset', () => {
    writeFile(
      join(tmp, 'home', '.config', 'mmost', '.env'),
      'MATTERMOST_URL=https://home.example.com\nMATTERMOST_TOKEN=home-token\nMATTERMOST_TEAM_NAME=home-team\n',
    );

    expect(loadConfig({ HOME: join(tmp, 'home') }).token).toBe('home-token');
  });

  it('does not fail on a missing file when the environment has everything', () => {
    expect(
      loadConfig({
        MMOST_ENV_FILE: join(tmp, 'absent.env'),
        MATTERMOST_URL: 'https://example.com',
        MATTERMOST_TOKEN: 'test-token',
        MATTERMOST_TEAM_ID: 'test-team-id',
      }).teamId,
    ).toBe('test-team-id');
  });

  it('names both sources and the checked path when settings are missing', () => {
    const path = join(tmp, 'absent.env');

    expect(() => loadConfig({ MMOST_ENV_FILE: path })).toThrow(/environment variables/);
    expect(() => loadConfig({ MMOST_ENV_FILE: path })).toThrow(`${path} (not found)`);
  });

  it('never puts setting values into the error message', () => {
    const path = writeFile(
      join(tmp, 'custom.env'),
      'MATTERMOST_URL=not-a-url-secret\nMATTERMOST_TOKEN=very-secret-token\n',
    );

    let message = '';
    try {
      loadConfig({ MMOST_ENV_FILE: path });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Invalid Mattermost URL');
    expect(message).toContain('read, but incomplete');
    expect(message).not.toContain('secret');
  });
});

describe('resolveEnvFilePath', () => {
  it('uses MMOST_ENV_FILE first', () => {
    expect(resolveEnvFilePath({ MMOST_ENV_FILE: '/a/b.env', XDG_CONFIG_HOME: '/x' })).toBe(
      '/a/b.env',
    );
  });

  it('uses XDG_CONFIG_HOME, then HOME', () => {
    expect(resolveEnvFilePath({ XDG_CONFIG_HOME: '/x', HOME: '/h' })).toBe('/x/mmost/.env');
    expect(resolveEnvFilePath({ XDG_CONFIG_HOME: '', HOME: '/h' })).toBe('/h/.config/mmost/.env');
  });
});

describe('parseEnvFile', () => {
  it('handles quotes, export, comments and foreign variables', () => {
    const content = [
      '# comment',
      '',
      'export MATTERMOST_URL="https://example.com"',
      "MATTERMOST_TOKEN='tok#en'",
      'MATTERMOST_TEAM_NAME=team # trailing comment',
      '  export MATTERMOST_TEAM_ID = "id \\"quoted\\""',
      'OTHER_SECRET=ignored',
      'not a line',
    ].join('\n');

    expect(parseEnvFile(content)).toEqual({
      MATTERMOST_URL: 'https://example.com',
      MATTERMOST_TOKEN: 'tok#en',
      MATTERMOST_TEAM_NAME: 'team',
      MATTERMOST_TEAM_ID: 'id "quoted"',
    });
  });

  it('handles CRLF line endings', () => {
    expect(parseEnvFile('MATTERMOST_URL=https://example.com\r\nMATTERMOST_TOKEN=t\r\n')).toEqual({
      MATTERMOST_URL: 'https://example.com',
      MATTERMOST_TOKEN: 't',
    });
  });
});
