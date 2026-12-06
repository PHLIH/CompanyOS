import { afterEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Container, type Root } from 'react-dom/client';
import type { SessionComputerStatus } from '@kortix/sdk';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

const { SessionComputerDetails, sessionComputerChipState, sessionComputerFix } = await import(
  './session-computer-indicator'
);
const { ComputerConnectedNote, computerPathExample } = await import(
  '../../internal/tunnel/computer-connect'
);

/** Synthetic fixtures in the daemon's `GET /kortix/computer` shape. */
const UNLINKED: SessionComputerStatus = {
  linked: false,
  computer: null,
  allows: { files: false, write: false, clipboard: false, open: false, notify: false },
  mount: { state: 'none' },
  mapped: [],
  unavailable: null,
  since: null,
};
const LINKED: SessionComputerStatus = {
  linked: true,
  computer: { name: 'Test Laptop', os: 'macos', user: 'tester', home: '/Users/tester' },
  allows: { files: true, write: true, clipboard: true, open: true, notify: false },
  mount: { state: 'mounted' },
  mapped: ['/Users', '/var/folders', '/private/var/folders'],
  unavailable: null,
  since: '2026-12-05T10:00:00.000Z',
};
const unavailable = (reason: NonNullable<SessionComputerStatus['unavailable']>['reason']): SessionComputerStatus => ({
  ...UNLINKED,
  unavailable: { reason, message: 'from the daemon' },
});

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  win.document.body.innerHTML = '';
});

async function render(node: React.ReactNode) {
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  root = createRoot(host as unknown as Container);
  await act(async () => root!.render(node));
  return host;
}

describe('sessionComputerChipState', () => {
  test('hidden until the daemon answers, and for a daemon older than the link', () => {
    expect(sessionComputerChipState(undefined)).toBe('hidden');
    expect(sessionComputerChipState(null)).toBe('hidden');
  });
  test('linked, idle (nothing in the way) and unavailable', () => {
    expect(sessionComputerChipState(LINKED)).toBe('linked');
    expect(sessionComputerChipState(UNLINKED)).toBe('idle');
    expect(sessionComputerChipState(unavailable('no_computer'))).toBe('unavailable');
  });
});

describe('sessionComputerFix', () => {
  test('each reason has its one fix, or none', () => {
    expect(sessionComputerFix('no_computer')).toBe('connect');
    expect(sessionComputerFix('no_file_access')).toBe('files');
    expect(sessionComputerFix('access_off')).toBe('access');
    expect(sessionComputerFix('computer_offline')).toBe('retry');
    expect(sessionComputerFix('not_private')).toBeNull();
    expect(sessionComputerFix('agent_outdated')).toBeNull();
  });
});

describe('SessionComputerDetails', () => {
  test('linked: the name, what it allows, and that its own paths work', async () => {
    const host = await render(<SessionComputerDetails status={LINKED} onFix={() => {}} />);
    const text = host.textContent ?? '';
    expect(text).toContain('Test Laptop');
    expect(text).toContain('Linked to this session. It allows files, the clipboard, and links.');
    expect(text).toContain('Paths like /Users/tester/… work here as they are.');
    expect(host.querySelector('button')).toBeNull();
  });

  test('no_computer: the reason and one action that opens the connect dialog', async () => {
    const fixes: string[] = [];
    const host = await render(
      <SessionComputerDetails status={unavailable('no_computer')} onFix={(fix) => fixes.push(fix)} />,
    );
    expect(host.textContent).toContain('Connect your computer, and this session opens its files at their own paths.');
    const buttons = host.querySelectorAll('button');
    expect(buttons.length).toBe(1);
    expect(buttons[0]!.textContent).toBe('Connect your computer');
    await act(async () => (buttons[0] as unknown as HTMLButtonElement).click());
    expect(fixes).toEqual(['connect']);
  });

  test('no_file_access: Turn on Files', async () => {
    const host = await render(<SessionComputerDetails status={unavailable('no_file_access')} onFix={() => {}} />);
    expect(host.querySelector('button')?.textContent).toBe('Turn on Files');
  });

  test('not_private: explains, and offers nothing to click', async () => {
    const host = await render(<SessionComputerDetails status={unavailable('not_private')} onFix={() => {}} />);
    expect(host.textContent).toContain('Only your private sessions reach your computer.');
    expect(host.querySelector('button')).toBeNull();
  });

  test('idle: Connect now asks for the link', async () => {
    const fixes: string[] = [];
    const host = await render(<SessionComputerDetails status={UNLINKED} onFix={(fix) => fixes.push(fix)} />);
    const button = host.querySelector('button')!;
    expect(button.textContent).toBe('Connect now');
    await act(async () => (button as unknown as HTMLButtonElement).click());
    expect(fixes).toEqual(['retry']);
  });
});

describe('the connect confirmation', () => {
  test('computerPathExample: the Desktop on a Mac, the home on Linux, nothing on Windows or without a home', () => {
    expect(computerPathExample('/Users/tester', 'darwin')).toBe('ls /Users/tester/Desktop');
    expect(computerPathExample('/home/tester/', 'linux')).toBe('ls /home/tester');
    expect(computerPathExample('/Users/Test User', 'darwin')).toBe("ls '/Users/Test User/Desktop'");
    expect(computerPathExample('C:\\Users\\tester', 'win32')).toBeNull();
    expect(computerPathExample(undefined, 'darwin')).toBeNull();
  });

  test('with the computer home: one command to copy', async () => {
    const host = await render(
      <ComputerConnectedNote
        name="Test Laptop"
        machine={{ machineInfo: { homeDir: '/Users/tester', platform: 'darwin' } }}
      />,
    );
    expect(host.textContent).toContain('Try it in a private session');
    expect(host.querySelector('code')?.textContent).toBe('ls /Users/tester/Desktop');
  });

  test('without it: one sentence', async () => {
    const host = await render(<ComputerConnectedNote name="Test Laptop" machine={undefined} />);
    expect(host.textContent).toBe('Paste a path from Test Laptop into a private session. It opens as it is.');
    expect(host.querySelector('code')).toBeNull();
  });
});

