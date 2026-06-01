import type { Stats } from 'node:fs'
import { statSync } from 'node:fs'
import path from 'node:path'
import { makeFetch } from 'supertest-fetch'
import { describe, expect, it } from 'vitest'
import { App } from '../../packages/app/src'
import { onErrorHandler } from '../../packages/app/src/onError'
import * as cookie from '../../packages/cookie-signature/src'
import { eTag } from '../../packages/etag/src'
import { parse as parseForwarded } from '../../packages/forwarded/src'
import { jsonp } from '../../packages/jsonp/src/index'
import { MemoryStore } from '../../packages/rate-limit/src'
import { getFreshOrStale, getRangeFromHeader, getRequestHeader, reqIs } from '../../packages/req/src'
import { fresh } from '../../packages/req/src/fresh'
import { append, download, formatResponse, redirect, setHeader } from '../../packages/res/src/index.js'
import { json, sendStatus } from '../../packages/send/src'
import { createETag, setCharset } from '../../packages/send/src/utils'
import { InitAppAndTest } from '../../test_helpers/initAppAndTest'
import { runServer } from '../../test_helpers/runServer'

const __dirname = import.meta.dirname

describe('send/utils - createETag', () => {
  it('should create an ETag from a Stats object', () => {
    // Use a real Stats instance from statSync to satisfy `instanceof Stats`
    const stats = statSync(__dirname)
    const result = createETag(stats, 'utf8')
    expect(result).toMatch(/^W\/"/)
  })

  it('should create an ETag from a string', () => {
    const result = createETag('hello', 'utf8')
    expect(result).toMatch(/^W\/"/)
  })

  it('should create an ETag from a Buffer', () => {
    const result = createETag(Buffer.from('hello'), 'utf8')
    expect(result).toMatch(/^W\/"/)
  })
})

describe('send/utils - setCharset', () => {
  it('should set charset on a content type', () => {
    expect(setCharset('text/html', 'utf-8')).toBe('text/html; charset=utf-8')
  })

  it('should override existing charset', () => {
    expect(setCharset('text/html; charset=ascii', 'utf-8')).toBe('text/html; charset=utf-8')
  })
})

describe('send/json - edge cases', () => {
  it('should remove Content-Length and Transfer-Encoding for undefined body', async () => {
    const app = runServer((_, res) => {
      res.setHeader('Content-Length', '10')
      res.setHeader('Transfer-Encoding', 'chunked')
      json(res)(undefined)
    })

    const response = await makeFetch(app)('/')
    expect(response.headers.get('Content-Length')).toBeNull()
    expect(response.headers.get('Transfer-Encoding')).toBeNull()
  })

  it('should handle null body by ending with null', async () => {
    const app = runServer((_, res) => json(res)(null))
    await makeFetch(app)('/').expectBody('')
  })
})

describe('send/sendStatus - edge cases', () => {
  it('should set Content-Type to text/plain', async () => {
    const app = runServer((req, res) => sendStatus(req, res)(200))
    await makeFetch(app)('/').expectHeader('Content-Type', 'text/plain; charset=utf-8')
  })
})

describe('cookie-signature - unsign edge cases', () => {
  it('should return false for a completely tampered value', () => {
    expect(cookie.unsign('tampered.invalidsignature', 'secret')).toBe(false)
  })

  it('should return the original value for a correctly signed cookie', () => {
    const signed = cookie.sign('test-value', 'my-secret')
    expect(cookie.unsign(signed, 'my-secret')).toBe('test-value')
  })

  it('should return false when the secret does not match', () => {
    const signed = cookie.sign('test-value', 'correct-secret')
    expect(cookie.unsign(signed, 'wrong-secret')).toBe(false)
  })

  it('should handle empty string value', () => {
    const signed = cookie.sign('', 'secret')
    expect(cookie.unsign(signed, 'secret')).toBe('')
  })
})

describe('res/append - numeric value', () => {
  it('should set a numeric value without merging with existing header', async () => {
    const app = runServer((_, res) => {
      setHeader(res)('X-Count', '5')
      append(res)('X-Count', 10)
      res.end()
    })

    await makeFetch(app)('/').expectHeader('X-Count', '10')
  })
})

describe('res/redirect - explicit status', () => {
  it('should use the provided status code', async () => {
    const app = runServer((req, res) => {
      redirect(req, res, () => {})('/new-url', 301)
    })

    await makeFetch(app)('/', { redirect: 'manual' }).expectStatus(301)
  })

  it('should default to 302 when no status is provided', async () => {
    const app = runServer((req, res) => {
      redirect(req, res, () => {})('/new-url')
    })

    await makeFetch(app)('/', { redirect: 'manual' }).expectStatus(302)
  })
})

describe('app/onError - parent delegation', () => {
  it('should delegate to parent error handler when using default handler', async () => {
    const parentApp = new App()
    const childApp = new App()

    let parentHandledError = false

    parentApp.onError = (_err, _req, res) => {
      parentHandledError = true
      res.writeHead(503).end('Parent handled')
    }

    // Bind child to parent
    childApp.parent = parentApp

    childApp.use((_req, _res) => {
      throw new Error('test error')
    })

    parentApp.use('/child', childApp)

    const server = parentApp.listen()

    await makeFetch(server)('/child/').expect(503, 'Parent handled')
    expect(parentHandledError).toBe(true)
  })

  it('should handle string errors with 500 status', async () => {
    const app = new App()

    app.onError = onErrorHandler

    app.use((_req, _res) => {
      throw 'string error'
    })

    const server = app.listen()
    await makeFetch(server)('/').expect(500, 'string error')
  })

  it('should handle Buffer errors with 500 status', async () => {
    const app = new App()

    app.onError = onErrorHandler

    app.use((_req, _res) => {
      throw Buffer.from('buffer error')
    })

    const server = app.listen()
    await makeFetch(server)('/').expect(500, 'buffer error')
  })

  it('should handle errors with a valid status code', async () => {
    const app = new App()

    app.onError = onErrorHandler

    app.use((_req, _res) => {
      const err: Error & { code?: number | string } = new Error('not found')
      err.code = 404
      throw err
    })

    const server = app.listen()
    await makeFetch(server)('/').expect(404, 'Not Found')
  })

  it('should handle errors with err.status', async () => {
    const app = new App()

    app.onError = onErrorHandler

    app.use((_req, _res) => {
      const err: Error & { status?: number } = new Error('forbidden')
      err.status = 403
      throw err
    })

    const server = app.listen()
    await makeFetch(server)('/').expect(403, 'Forbidden')
  })

  it('should fall back to err.message for unknown error codes', async () => {
    const app = new App()

    app.onError = onErrorHandler

    app.use((_req, _res) => {
      const err: Error & { code?: number | string } = new Error('something went wrong')
      err.code = 'ENOENT'
      throw err
    })

    const server = app.listen()
    await makeFetch(server)('/').expect(500, 'something went wrong')
  })
})

describe('rate-limit/memory-store - incr existing key', () => {
  it('should increment an existing key', async () => {
    const store = new MemoryStore(-1)

    await new Promise<void>((resolve) => {
      store.incr('key1', (err, hits) => {
        expect(err).toBeNull()
        expect(hits).toBe(1)
        resolve()
      })
    })

    await new Promise<void>((resolve) => {
      store.incr('key1', (err, hits) => {
        expect(err).toBeNull()
        expect(hits).toBe(2)
        resolve()
      })
    })
  })

  it('should provide resetTime in callback', async () => {
    const store = new MemoryStore(60000)

    await new Promise<void>((resolve) => {
      store.incr('key1', (err, _hits, resetTime) => {
        expect(err).toBeNull()
        expect(resetTime).toBeInstanceOf(Date)
        expect(resetTime.getTime()).toBeGreaterThan(Date.now())
        resolve()
      })
    })
  })

  it('should calculate next reset time based on windowMs', () => {
    const store = new MemoryStore(10000)
    const resetTime = store.calculateNextResetTime(10000)
    expect(resetTime.getTime()).toBeGreaterThan(Date.now())
    expect(resetTime.getTime()).toBeLessThanOrEqual(Date.now() + 10000 + 100)
  })
})

describe('res/format - default function handling', () => {
  it('should call default function when no matching type and default exists', async () => {
    const app = runServer((req, res) => {
      formatResponse(req, res, () => {})({
        default: () => res.end('default response')
      })
    })

    await makeFetch(app)('/', {
      headers: { Accept: 'image/webp' }
    }).expect(200, 'default response')
  })
})

describe('etag - strong ETag without weak option', () => {
  it('should generate a strong ETag when weak is false', () => {
    const result = eTag('hello world', { weak: false })
    expect(result).not.toMatch(/^W\//)
    expect(result).toMatch(/^"/)
  })

  it('should generate a weak ETag for Stats objects by default', () => {
    const stats = { mtime: new Date(), size: 100 } as Stats
    const result = eTag(stats)
    expect(result).toMatch(/^W\//)
  })

  it('should generate a strong ETag for empty Buffer', () => {
    const result = eTag(Buffer.alloc(0))
    expect(result).toBe('"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"')
  })
})

describe('forwarded - parse edge cases', () => {
  it('should handle empty string', () => {
    expect(parseForwarded('')).toEqual([])
  })

  it('should handle only whitespace', () => {
    expect(parseForwarded('   ')).toEqual([])
  })

  it('should handle single address with trailing spaces', () => {
    expect(parseForwarded('10.0.0.1   ')).toEqual(['10.0.0.1'])
  })

  it('should handle multiple addresses with mixed spacing', () => {
    expect(parseForwarded('10.0.0.1, 10.0.0.2 , 10.0.0.3')).toEqual(['10.0.0.3', '10.0.0.2', '10.0.0.1'])
  })
})

describe('req/fresh - ETag comparison edge cases', () => {
  it('should match weak etag against strong etag', () => {
    expect(fresh({ 'if-none-match': 'W/"abc"' }, { etag: '"abc"' })).toBe(true)
  })

  it('should match strong etag against weak etag', () => {
    expect(fresh({ 'if-none-match': '"abc"' }, { etag: 'W/"abc"' })).toBe(true)
  })

  it('should handle multiple etags in if-none-match', () => {
    expect(fresh({ 'if-none-match': '"aaa", "bbb", "ccc"' }, { etag: '"bbb"' })).toBe(true)
  })

  it('should return false when no etags match', () => {
    expect(fresh({ 'if-none-match': '"aaa", "bbb"' }, { etag: '"ccc"' })).toBe(false)
  })

  it('should return true for wildcard if-none-match', () => {
    expect(fresh({ 'if-none-match': '*' }, { etag: '"anything"' })).toBe(true)
  })

  it('should return false when no if-modified-since or if-none-match', () => {
    expect(fresh({}, {})).toBe(false)
  })

  it('should return false when cache-control is no-cache', () => {
    expect(fresh({ 'if-none-match': '"abc"', 'cache-control': 'no-cache' }, { etag: '"abc"' })).toBe(false)
  })

  it('should return false when etag is missing from response', () => {
    expect(fresh({ 'if-none-match': '"abc"' }, {})).toBe(false)
  })

  it('should check if-modified-since when present', () => {
    const lastModified = 'Wed, 01 Jan 2020 00:00:00 GMT'
    expect(fresh({ 'if-modified-since': 'Thu, 02 Jan 2020 00:00:00 GMT' }, { 'last-modified': lastModified })).toBe(
      true
    )
  })

  it('should return false when last-modified is after if-modified-since', () => {
    expect(
      fresh(
        { 'if-modified-since': 'Wed, 01 Jan 2020 00:00:00 GMT' },
        { 'last-modified': 'Thu, 02 Jan 2020 00:00:00 GMT' }
      )
    ).toBe(false)
  })

  it('should return false when last-modified header is missing', () => {
    expect(fresh({ 'if-modified-since': 'Wed, 01 Jan 2020 00:00:00 GMT' }, {})).toBe(false)
  })

  it('should handle etags with spaces in if-none-match', () => {
    expect(fresh({ 'if-none-match': '  "aaa" , "bbb"  ' }, { etag: '"bbb"' })).toBe(true)
  })
})

describe('jsonp - stringify edge cases', () => {
  it('should use replacer option in stringify', async () => {
    const { fetch } = InitAppAndTest((req, res) =>
      jsonp(req, res)(
        { key: 'value', secret: 'hidden' },
        {
          replacer: (key, val) => (key === 'secret' ? undefined : val)
        }
      )
    )

    await fetch('/').expect(200, '{"key":"value"}')
  })

  it('should use spaces option in stringify', async () => {
    const { fetch } = InitAppAndTest((req, res) => jsonp(req, res)({ a: 1 }, { spaces: 0 }))

    await fetch('/').expect(200, '{"a":1}')
  })

  it('should handle callback with special characters stripped', async () => {
    const { fetch } = InitAppAndTest((req, res) => jsonp(req, res)({ ok: true }))

    await fetch('/?callback=my.func$123')
      .expect('Content-Type', 'text/javascript; charset=utf-8')
      .expect(200, '/**/ typeof my.func$123 === \'function\' && my.func$123({"ok":true});')
  })

  it('should strip dangerous characters from callback name', async () => {
    const { fetch } = InitAppAndTest((req, res) => jsonp(req, res)({ ok: true }))

    await fetch('/?callback=alert(1)').expect('Content-Type', 'text/javascript; charset=utf-8')
  })

  it('should not use JSONP when callback is empty string', async () => {
    const { fetch } = InitAppAndTest((req, res) => jsonp(req, res)({ ok: true }))

    await fetch('/?callback=').expect('Content-Type', 'application/json; charset=utf-8')
  })
})

describe('req/index - getRequestHeader edge cases', () => {
  it('should return default header for non-special headers', async () => {
    const app = runServer((req, res) => {
      res.end(getRequestHeader(req)('x-custom') || 'none')
    })

    await makeFetch(app)('/', {
      headers: { 'X-Custom': 'custom-value' }
    }).expect('custom-value')
  })
})

describe('req/index - getRangeFromHeader', () => {
  it('should return undefined when no range header is present', async () => {
    const app = runServer((req, res) => {
      const result = getRangeFromHeader(req)(100)
      res.end(result === undefined ? 'no range' : 'has range')
    })

    await makeFetch(app)('/').expect('no range')
  })

  it('should parse range header when present', async () => {
    const app = runServer((req, res) => {
      const result = getRangeFromHeader(req)(100)
      res.end(JSON.stringify(result))
    })

    await makeFetch(app)('/', {
      headers: { Range: 'bytes=0-50' }
    }).expect(200)
  })
})

describe('req/index - getFreshOrStale', () => {
  it('should return false for POST requests', async () => {
    const app = runServer((req, res) => {
      res.end(String(getFreshOrStale(req, res)))
    })

    await makeFetch(app)('/', { method: 'POST' }).expect('false')
  })

  it('should return false for non-2xx/304 status', async () => {
    const app = runServer((req, res) => {
      res.statusCode = 500
      res.end(String(getFreshOrStale(req, res)))
    })

    await makeFetch(app)('/').expect('false')
  })
})

describe('req/index - reqIs', () => {
  it('should check content type against given types', async () => {
    const app = runServer((req, res) => {
      const result = reqIs(req)('json', 'html')
      res.end(result || 'no match')
    })

    await makeFetch(app)('/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }).expect('json')
  })

  it('should return false for no content-type', async () => {
    const app = runServer((req, res) => {
      const result = reqIs(req)('json')
      res.end(result === false ? 'false' : 'matched')
    })

    await makeFetch(app)('/').expect('false')
  })
})

describe('res/download - function overloads', () => {
  it('should accept callback as second argument', async () => {
    let _callbackInvoked = false

    const app = runServer((req, res) => {
      download(req, res)(path.join(__dirname, '../fixtures', 'favicon.ico'), (_err) => {
        _callbackInvoked = true
      })
    })

    await makeFetch(app)('/').expect('Content-Disposition', 'attachment; filename="favicon.ico"').expect(200)
  })

  it('should accept callback as third argument with filename', async () => {
    const app = runServer((req, res) => {
      download(req, res)(path.join(__dirname, '../fixtures', 'favicon.ico'), 'custom-name.ico', (_err) => {
        // callback
      })
    })

    await makeFetch(app)('/').expect('Content-Disposition', 'attachment; filename="custom-name.ico"').expect(200)
  })
})

describe('app/response - renderTemplate error', () => {
  it('should throw when render callback receives an error', async () => {
    const app = new App()

    app.engine('test', (_path, _data, _opts, cb) => {
      cb(new Error('render failed'), '')
    })

    app.set('views', path.join(__dirname, '../fixtures'))
    app.set('view engine', 'test')

    // Create a dummy template file so view lookup succeeds
    const fs = await import('node:fs')
    const templatePath = path.join(__dirname, '../fixtures/template.test')
    fs.writeFileSync(templatePath, '')

    app.get('/', (_req, res) => {
      try {
        res.render('template')
      } catch (e) {
        res.status(500).send((e as Error).message)
      }
    })

    const server = app.listen()
    await makeFetch(server)('/').expect(500, 'render failed')

    // Cleanup
    fs.unlinkSync(templatePath)
  })
})
