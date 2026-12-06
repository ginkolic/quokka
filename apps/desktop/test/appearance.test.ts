import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_DESKTOP_APPEARANCE,
  isThemeSource,
  loadDesktopAppearance,
  loadThemeSource,
  saveDesktopAppearance,
  saveThemeSource,
} from '../src/window-state.ts';

test('desktop theme source persists and falls back safely to system', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-theme-'));
  try {
    const file = join(dir, 'appearance.json');
    assert.equal(loadThemeSource(file), 'system');

    saveThemeSource(file, 'dark');
    assert.equal(loadThemeSource(file), 'dark');

    saveThemeSource(file, 'light');
    assert.equal(loadThemeSource(file), 'light');

    writeFileSync(file, JSON.stringify({ themeSource: 'invalid' }));
    assert.equal(loadThemeSource(file), 'system');

    writeFileSync(file, '{not json');
    assert.equal(loadThemeSource(file), 'system');

    assert.equal(isThemeSource('system'), true);
    assert.equal(isThemeSource('light'), true);
    assert.equal(isThemeSource('dark'), true);
    assert.equal(isThemeSource('sepia'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop full appearance persists across origins and migrates legacy themeSource files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quokka-appearance-'));
  try {
    const file = join(dir, 'appearance.json');

    // Missing file reports persisted: false with clean defaults.
    assert.deepEqual(loadDesktopAppearance(file), {
      appearance: DEFAULT_DESKTOP_APPEARANCE,
      persisted: false,
    });

    // Legacy file with only themeSource migrates cleanly.
    writeFileSync(file, JSON.stringify({ themeSource: 'dark' }));
    assert.deepEqual(loadDesktopAppearance(file), {
      appearance: { theme: 'dark', fontSize: 'standard', readingWidth: 'standard' },
      persisted: true,
    });

    // Partial updates preserve existing fields.
    const saved = saveDesktopAppearance(file, { fontSize: 'large', readingWidth: 'wide' });
    assert.deepEqual(saved, { theme: 'dark', fontSize: 'large', readingWidth: 'wide' });
    assert.deepEqual(loadDesktopAppearance(file), {
      appearance: { theme: 'dark', fontSize: 'large', readingWidth: 'wide' },
      persisted: true,
    });

    // saveThemeSource keeps fontSize and readingWidth intact.
    saveThemeSource(file, 'light');
    assert.deepEqual(loadDesktopAppearance(file).appearance, {
      theme: 'light',
      fontSize: 'large',
      readingWidth: 'wide',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
