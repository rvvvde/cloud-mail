import assert from 'node:assert/strict'
import test from 'node:test'
import {createWsClient} from '../src/websocket/client.js'

function setup(t, options = {}) {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']})
  const sockets = []
  let pulls = 0
  globalThis.window = Object.assign(new EventTarget(), {
    location: {origin: 'https://example.test'},
    setTimeout, clearTimeout, setInterval, clearInterval
  })
  globalThis.document = Object.assign(new EventTarget(), {visibilityState: 'visible'})
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: {getItem: () => 'test-token'}})
  globalThis.WebSocket = class {
    static OPEN = 1
    static CLOSED = 3
    constructor() { sockets.push(this) }
    open() { this.readyState = 1; this.onopen() }
    send() {}
    push(accountId = 1) {
      this.onmessage({data: JSON.stringify({type: 'new_message', accountId})})
    }
    close(code = 1006) { this.readyState = 3; this.onclose?.({code}) }
  }
  const ws = createWsClient('inbox')
  ws.start({
    isEnabled: () => true,
    isReady: () => true,
    pull() { pulls++ },
    ...options
  })
  t.after(() => ws.stop())
  sockets[0].open()
  return {
    sockets, ws, pulls: () => pulls,
    visible(value) {
      document.visibilityState = value ? 'visible' : 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
    },
    tick() { t.mock.timers.tick(1000) }
  }
}

test('hidden tab and cached routes defer a burst until both are visible', async t => {
  const {sockets, ws, visible, tick, pulls} = setup(t)
  sockets[0].push()
  visible(false)
  for (let i = 0; i < 100; i++) sockets[0].push()
  tick()
  ws.setActive(false)
  visible(true)
  tick()
  assert.equal(pulls(), 0)
  ws.setActive(true)
  tick()
  assert.equal(pulls(), 1)
  await Promise.resolve()
  ws.setActive(false)
  ws.setActive(true)
  tick()
  assert.equal(pulls(), 1)
})

test('first page and account filter gate pulls, with no concurrent requests', async t => {
  const deferred = Promise.withResolvers()
  let ready = false
  let calls = 0
  const {sockets, ws, tick} = setup(t, {
    isReady: () => ready,
    acceptMessage: event => event.accountId === 1,
    pull() { calls++; return deferred.promise }
  })
  sockets[0].push(2)
  tick()
  ready = true
  ws.flushPending()
  tick()
  assert.equal(calls, 0)
  ready = false
  sockets[0].push()
  tick()
  assert.equal(calls, 0)
  ready = true
  ws.flushPending()
  tick()
  for (let i = 0; i < 20; i++) {
    sockets[0].push()
    tick()
  }
  assert.equal(calls, 1)
  deferred.resolve()
  await Promise.resolve()
  tick()
  assert.equal(calls, 2)
})

test('disconnection waits for foreground and authorization errors stop retries', t => {
  const {sockets, visible, tick, pulls} = setup(t)
  visible(false)
  sockets[0].close()
  tick()
  assert.equal(sockets.length, 1)
  visible(true)
  sockets[1].open()
  tick()
  assert.equal(pulls(), 1)
  sockets[1].close(4401)
  visible(false)
  visible(true)
  tick()
  assert.equal(sockets.length, 2)
})

test('stop cancels queued work', t => {
  const {sockets, ws, tick, pulls} = setup(t)
  sockets[0].push()
  ws.stop()
  tick()
  assert.equal(pulls(), 0)
})
