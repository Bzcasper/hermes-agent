import { afterEach, describe, expect, it, vi } from 'vitest'

import { GrokRealtimeSession } from './voice-grok-realtime'

type Internal = {
  handleEvent: (json: string) => void
  ws: { readyState: number; send: (data: string) => void }
  activeDelegationId: null | string
}

const handlers = () => ({
  onDelegation: vi.fn(),
  onClosed: vi.fn(),
  onError: vi.fn(),
  onTranscript: vi.fn()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Hermes Grok realtime transport', () => {
  it('delegates the cumulative Grok STT transcript once after VAD stops', () => {
    vi.useFakeTimers()
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const internal = session as unknown as Internal

    internal.handleEvent(JSON.stringify({ type: 'input_audio_buffer.speech_started' }))
    internal.handleEvent(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.updated',
      transcript: 'Hello, could'
    }))
    internal.handleEvent(JSON.stringify({
      type: 'conversation.item.input_audio_transcription.updated',
      transcript: 'Hello, could you check my agent?'
    }))
    internal.handleEvent(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }))
    vi.advanceTimersByTime(1200)

    expect(events.onDelegation).toHaveBeenCalledTimes(1)
    expect(events.onDelegation.mock.calls[0][1][0].text)
      .toBe('Hello, could you check my agent?')
  })


  it('waits for Grok final repeated STT completions and delegates the full turn once', () => {
    vi.useFakeTimers()
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const internal = session as unknown as Internal

    internal.handleEvent(JSON.stringify({ type: 'input_audio_buffer.speech_started' }))
    internal.handleEvent(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hermes, please' }))
    internal.handleEvent(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }))
    vi.advanceTimersByTime(850)
    internal.handleEvent(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hermes, please check the status' }))
    vi.advanceTimersByTime(900)
    internal.handleEvent(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hermes, please check the status of Grok realtime voice.' }))
    vi.advanceTimersByTime(1199)
    expect(events.onDelegation).toHaveBeenCalledTimes(0)
    vi.advanceTimersByTime(1)
    expect(events.onDelegation).toHaveBeenCalledTimes(1)
    expect(events.onDelegation.mock.calls[0][1][0].text)
      .toBe('Hermes, please check the status of Grok realtime voice.')
    internal.handleEvent(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hermes, please check the status of Grok realtime voice.' }))
    vi.advanceTimersByTime(1500)
    expect(events.onDelegation).toHaveBeenCalledTimes(1)
  })

  it('allows the same sentence in two distinct voice turns', () => {
    vi.useFakeTimers()
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const internal = session as unknown as Internal

    for (let i = 0; i < 2; i += 1) {
      internal.handleEvent(JSON.stringify({ type: 'input_audio_buffer.speech_started' }))
      internal.handleEvent(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Check status.' }))
      internal.handleEvent(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }))
      vi.advanceTimersByTime(1200)
    }

    expect(events.onDelegation).toHaveBeenCalledTimes(2)
  })

  it('does not publish unsolicited audio as an Hermes assistant reply', () => {
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const internal = session as unknown as Internal
    const sent: string[] = []
    internal.ws = { readyState: WebSocket.OPEN, send: text => sent.push(text) }
    internal.handleEvent(JSON.stringify({ type: 'response.created' }))
    internal.handleEvent(JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: 'Unsolicited speech' }))
    internal.handleEvent(JSON.stringify({ type: 'response.done' }))
    expect(JSON.parse(sent[0])).toEqual({ type: 'response.cancel' })
    expect(events.onTranscript).not.toHaveBeenCalled()
  })

  it('voices only Hermes output through Grok force_message', () => {
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const internal = session as unknown as Internal
    const sent: string[] = []
    internal.ws = { readyState: WebSocket.OPEN, send: text => sent.push(text) }
    internal.activeDelegationId = 'grok_1'

    session.speak('grok_1', 'The service is healthy.')
    session.speak('old_turn', 'Do not speak this.')

    expect(sent).toHaveLength(1)
    const event = JSON.parse(sent[0])
    expect(event.type).toBe('conversation.item.create')
    expect(event.item.type).toBe('force_message')
    expect(event.item.content[0].text).toBe('The service is healthy.')
  })

  it('cancels unsolicited voice responses instead of bypassing Hermes', () => {
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const internal = session as unknown as Internal
    const sent: string[] = []
    internal.ws = { readyState: WebSocket.OPEN, send: text => sent.push(text) }
    internal.handleEvent(JSON.stringify({ type: 'response.created' }))

    expect(JSON.parse(sent[0])).toEqual({ type: 'response.cancel' })
  })
})


describe('Grok realtime socket startup', () => {
  function audioAndSocket() {
    const stop = vi.fn()
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 }, onaudioprocess: null })
    class FakeAudioContext {
      destination = {}
      createMediaStreamSource = node
      createScriptProcessor = node
      createGain = node
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
    }
    const sockets: FakeSocket[] = []
    class FakeSocket {
      static OPEN = 1
      readyState = 0
      onopen: null | (() => void) = null
      onerror: null | (() => void) = null
      onclose: null | ((event: { code: number }) => void) = null
      onmessage = null
      send = vi.fn()
      constructor() { sockets.push(this) }
      close() {
        if (this.readyState === 3) {return}
        this.readyState = 3
        this.onclose?.({ code: 1000 })
      }
    }
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('WebSocket', FakeSocket)
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] })
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
    return { sockets, stop, getUserMedia }
  }

  it.each([1000, 1006])('rejects startup and releases the microphone on pre-open close %s', async code => {
    vi.useFakeTimers()
    const { sockets, stop } = audioAndSocket()
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const outcome = session.start([]).then(() => 'resolved', (error: Error) => error.message)
    await Promise.resolve()
    sockets[0].readyState = 3
    sockets[0].onclose?.({ code })
    await vi.advanceTimersByTimeAsync(0)
    expect(await Promise.race([outcome, Promise.resolve('pending')])).toBe('Grok realtime connection closed before opening')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(events.onClosed).toHaveBeenCalledTimes(1)
  })

  it('settles explicit cancellation while connecting without waiting for a close event', async () => {
    const { sockets, stop } = audioAndSocket()
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const outcome = session.start([]).then(() => 'resolved', (error: Error) => error.message)
    await Promise.resolve()
    sockets[0].close = vi.fn()
    session.close()
    expect(await outcome).toBe('Grok realtime session closed during startup')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(events.onClosed).toHaveBeenCalledTimes(1)
    expect(sockets[0].send).not.toHaveBeenCalled()
  })

  it('stops a late microphone stream after cancellation without opening a socket', async () => {
    const { sockets, stop, getUserMedia } = audioAndSocket()
    let grant!: (stream: { getTracks: () => { stop: typeof stop }[] }) => void
    getUserMedia.mockReturnValueOnce(new Promise(resolve => { grant = resolve }))
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const outcome = session.start([]).then(() => 'resolved', (error: Error) => error.message)
    session.close()
    grant({ getTracks: () => [{ stop }] })
    expect(await outcome).toBe('Grok realtime session closed during microphone startup')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(sockets).toHaveLength(0)
    expect(events.onClosed).toHaveBeenCalledTimes(1)
  })

  it('opens normally and cleans up once on a later socket disconnect', async () => {
    const { sockets, stop } = audioAndSocket()
    const events = handlers()
    const session = new GrokRealtimeSession(events)
    const opening = session.start([])
    await Promise.resolve()
    sockets[0].readyState = WebSocket.OPEN
    sockets[0].onopen?.()
    await opening
    expect(session.connected).toBe(true)
    expect(JSON.parse(sockets[0].send.mock.calls[0][0])).toMatchObject({ type: 'session.update', session: { voice: 'eve' } })
    sockets[0].readyState = 3
    sockets[0].onclose?.({ code: 1006 })
    session.close()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(events.onClosed).toHaveBeenCalledTimes(1)
  })
})
