import { describe, expect, test } from 'bun:test'
import {
  AUTH_UI_HINT_CLASS,
  AUTH_UI_HINT_HEAD_SCRIPT,
  AUTH_UI_HINT_STORAGE_KEY,
  clearAuthUiHint,
  parseAuthUiHint,
  readAuthUiHint,
  writeAuthUiHint
} from '../utils/authUiHint'

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    }
  }
}

describe('auth UI hint storage', () => {
  test('round-trips a display-only user name hint and clears it on signout', () => {
    const storage = createMemoryStorage()

    expect(readAuthUiHint(storage)).toBeNull()

    writeAuthUiHint({ name: 'テストユーザー' }, storage)
    expect(readAuthUiHint(storage)).toEqual({ name: 'テストユーザー' })

    writeAuthUiHint({ name: '   ' }, storage)
    expect(readAuthUiHint(storage)).toEqual({ name: null })

    clearAuthUiHint(storage)
    expect(readAuthUiHint(storage)).toBeNull()
  })

  test('ignores malformed or non-object storage values safely', () => {
    for (const raw of [null, undefined, '', 'not-json', 'null', '123', '"text"']) {
      expect(parseAuthUiHint(raw)).toBeNull()
    }

    expect(parseAuthUiHint('{"name":42}')).toEqual({ name: null })
    expect(parseAuthUiHint('{}')).toEqual({ name: null })
  })

  test('handles storage errors without throwing', () => {
    const brokenStorage = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      }
    }

    expect(readAuthUiHint(brokenStorage)).toBeNull()
    expect(() => writeAuthUiHint({ name: 'user' }, brokenStorage)).not.toThrow()
    expect(() => clearAuthUiHint(brokenStorage)).not.toThrow()
  })

  test('handles throwing localStorage getter without throwing', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Access is denied for this document.', 'SecurityError')
      }
    })

    try {
      expect(readAuthUiHint()).toBeNull()
      expect(() => writeAuthUiHint({ name: 'user' })).not.toThrow()
      expect(() => clearAuthUiHint()).not.toThrow()
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'localStorage', originalDescriptor)
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage')
      }
    }
  })

  test('head script references the storage key and html class name', () => {
    expect(AUTH_UI_HINT_HEAD_SCRIPT).toContain(AUTH_UI_HINT_STORAGE_KEY)
    expect(AUTH_UI_HINT_HEAD_SCRIPT).toContain(AUTH_UI_HINT_CLASS)
  })
})
