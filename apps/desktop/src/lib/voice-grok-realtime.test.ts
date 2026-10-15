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
