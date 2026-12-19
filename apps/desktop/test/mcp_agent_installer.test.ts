// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installMcpAgents, listMcpAgentTargets } from '../src/main/mcp/agent_installer';

const current = { url: 'http://127.0.0.1:48765', token: 'test-token' };
const currentEntry = {
  type: 'http',
  url: current.url,
  headers: { Authorization: `Bearer ${current.token}` },
};
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'weq-mcp-agent-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('APPDATA', join(home, 'AppData', 'Roaming'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function makeUserDir(product: string): string {
  const platformDirs: Partial<Record<NodeJS.Platform, string[]>> = {
    darwin: ['Library', 'Application Support'],
    win32: ['AppData', 'Roaming'],
  };
  const dir = join(home, ...(platformDirs[process.platform] ?? ['.config']), product, 'User');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function scan(key: string) {
  return listMcpAgentTargets(current).find((target) => target.key === key);
}

describe('VS Code MCP installation', () => {
  it('recognizes an existing user-profile server in JSONC and skips rewriting it', () => {
    const configPath = join(makeUserDir('Code'), 'mcp.json');
    const config = `{
  // User's MCP servers
  "servers": {
    "weq": {
      "headers": ${JSON.stringify(currentEntry.headers)},
      "url": ${JSON.stringify(current.url)},
      "type": "http",
    },
  },
}\n`;
    writeFileSync(configPath, config);

    expect(scan('vs-code')).toMatchObject({
      configPath,
      available: true,
      installed: true,
      upToDate: true,
    });
    expect(installMcpAgents(['vs-code'], current)[0]?.status).toBe('up-to-date');
    expect(readFileSync(configPath, 'utf8')).toBe(config);
  });

  it('updates only WeQ in the Insiders MCP file, preserving unrelated data and comments', () => {
    const dir = makeUserDir('Code - Insiders');
    const configPath = join(dir, 'mcp.json');
    const settingsPath = join(dir, 'settings.json');
    const settings = '{ "editor.fontSize": 14 }';
    writeFileSync(settingsPath, settings);
    writeFileSync(
      configPath,
      `{
  "inputs": [{ "id": "example", "type": "promptString" }],
  "servers": {
    // Keep this other server
    "other": { "command": "example", "type": "stdio" },
    "weq": ${JSON.stringify({ ...currentEntry, url: 'http://127.0.0.1:48764' })},
  },
}\n`,
    );

    expect(scan('vs-code-insiders')).toMatchObject({
      configPath,
      installed: true,
      upToDate: false,
    });
    expect(installMcpAgents(['vs-code-insiders'], current)[0]?.status).toBe('updated');
    expect(scan('vs-code-insiders')).toMatchObject({ installed: true, upToDate: true });
    const updated = readFileSync(configPath, 'utf8');
    expect(updated).toContain('// Keep this other server');
    expect(parse(updated, [], { allowTrailingComma: true })).toEqual({
      inputs: [{ id: 'example', type: 'promptString' }],
      servers: { other: { command: 'example', type: 'stdio' }, weq: currentEntry },
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(settings);
  });

  it('creates mcp.json for a first install instead of writing to legacy settings', () => {
    const dir = makeUserDir('Code');
    const configPath = join(dir, 'mcp.json');
    const settingsPath = join(dir, 'settings.json');
    const legacy = JSON.stringify({ mcp: { servers: { weq: currentEntry } } });
    writeFileSync(settingsPath, legacy);

    expect(scan('vs-code')).toMatchObject({ available: true, installed: false });
    expect(installMcpAgents(['vs-code'], current)[0]).toMatchObject({
      configPath,
      status: 'installed',
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))).toEqual({
      servers: { weq: currentEntry },
    });
    expect(readFileSync(settingsPath, 'utf8')).toBe(legacy);
  });

  it('does not overwrite a malformed MCP config', () => {
    const configPath = join(makeUserDir('Code'), 'mcp.json');
    const broken = '{ "servers": { "other": } }';
    writeFileSync(configPath, broken);

    expect(scan('vs-code')?.error).toBeTruthy();
    expect(installMcpAgents(['vs-code'], current)[0]?.status).toBe('error');
    expect(readFileSync(configPath, 'utf8')).toBe(broken);
  });
});

describe('DeepSeek Harness MCP installation', () => {
  it('writes a home-level cordis.patch.yml insert and is idempotent', () => {
    const dshHome = join(home, '.dsh');
    mkdirSync(dshHome, { recursive: true });
    vi.stubEnv('DSH_HOME', dshHome);
    const configPath = join(dshHome, 'cordis.patch.yml');

    expect(scan('dsh')).toMatchObject({ configPath, available: true, installed: false });
    const first = installMcpAgents(['dsh'], current)[0];
    expect(first).toMatchObject({ key: 'dsh', configPath, status: 'installed' });
    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('- insert:');
    expect(text).toContain('id: mcp-weq');
    expect(text).toContain('@deepseek-ai/dsh-mcp-client');
    expect(text).toContain('serverName: weq');
    expect(text).toContain('transport: streamable-http');
    expect(text).toContain(`url: '${current.url}/mcp'`);
    expect(text).toContain(`Authorization: 'Bearer ${current.token}'`);

    expect(scan('dsh')).toMatchObject({ installed: true, upToDate: true });
    expect(installMcpAgents(['dsh'], current)[0]?.status).toBe('up-to-date');
    expect(readFileSync(configPath, 'utf8')).toBe(text);
  });

  it('updates only its own block and preserves comments and !!js patch entries', () => {
    const dshHome = join(home, '.dsh');
    mkdirSync(dshHome, { recursive: true });
    vi.stubEnv('DSH_HOME', dshHome);
    const configPath = join(dshHome, 'cordis.patch.yml');
    const existing = [
      '# my tweak layer',
      '- id: llm-provider',
      '  config:',
      '    token: !!js process.env.TOKEN',
      '',
      '- insert:',
      '    - id: mcp-weq',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: weq',
      '        transport: streamable-http',
      "        url: 'http://127.0.0.1:1/mcp'",
      '        headers:',
      "          Authorization: 'Bearer old-token'",
      '',
    ].join('\n');
    writeFileSync(configPath, existing);
    expect(scan('dsh')).toMatchObject({ installed: true, upToDate: false });

    const result = installMcpAgents(['dsh'], current)[0];
    expect(result?.status).toBe('updated');
    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('# my tweak layer');
    expect(text).toContain('token: !!js process.env.TOKEN');
    expect(text).toContain('- id: llm-provider');
    expect(text).not.toContain('old-token');
    expect(text).not.toContain('127.0.0.1:1/mcp');
    expect(text.match(/id: mcp-weq/g)).toHaveLength(1);
    expect(text.match(/- insert:/g)).toHaveLength(1);
    expect(text).toContain(`url: '${current.url}/mcp'`);
    expect(scan('dsh')).toMatchObject({ installed: true, upToDate: true });

    const next = { ...current, url: 'http://127.0.0.1:50000', token: 'next-token' };
    expect(installMcpAgents(['dsh'], next)[0]?.status).toBe('updated');
    const refreshed = readFileSync(configPath, 'utf8');
    expect(refreshed).toContain(`url: '${next.url}/mcp'`);
    expect(refreshed).toContain("Authorization: 'Bearer next-token'");
    expect(refreshed.match(/id: mcp-weq/g)).toHaveLength(1);
    expect(refreshed).toContain('token: !!js process.env.TOKEN');
  });

  it('creates the home patch file when the dsh home directory exists', () => {
    const dshHome = join(home, '.dsh');
    mkdirSync(dshHome, { recursive: true });
    vi.stubEnv('DSH_HOME', dshHome);
    const configPath = join(dshHome, 'cordis.patch.yml');
    expect(scan('dsh')).toMatchObject({ available: true, installed: false });
    expect(installMcpAgents(['dsh'], current)[0]?.status).toBe('installed');
    expect(readFileSync(configPath, 'utf8')).toContain('id: mcp-weq');
  });
});
