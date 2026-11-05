/**
 * Grok2API full-duplex WebSocket voice transport for Hermes Desktop.
 *
 * Renderer -> loopback :8004 -> SSH -> NUC credential-injecting bridge ->
 * Grok2API /v1/realtime. The browser never receives an API key.
 *
 * Grok handles microphone transcriptions and synthesized audio. All user turns
 * delegate to Hermes' existing useVoiceLiveConversation hook.
 */
import type { LiveHistoryMessage, LiveTranscriptFragment, VoiceLiveHandlers } from './voice-live'

const ADDRESS = 'ws://127.0.0.1:8004/v1/realtime?model=grok-voice-latest'
const INPUT_RATE = 24000
const OUTPUT_RATE = 24000
const MAX_BUFFERED = 512_000
const MAX_AUDIO_BYTES = 2_000_000

type EventShape = {
  type?: string
  delta?: string
  transcript?: string
  text?: string
  error?: { code?: string; message?: string }
  call_id?: string
  name?: string
  arguments?: string
  session?: { id?: string }
  item?: { content?: Array<{ transcript?: string; text?: string }> }
}

function pcmFromFloat(input: Float32Array, inputRate: number): Uint8Array {
  const ratio = inputRate / INPUT_RATE
  const count = Math.floor(input.length / ratio)
  const bytes = new Uint8Array(count * 2)
  const view = new DataView(bytes.buffer)

  for (let i = 0; i < count; i += 1) {
    const source = Math.min(input.length - 1, Math.floor(i * ratio))
    const sample = Math.max(-1, Math.min(1, input[source]))
    view.setInt16(i * 2, sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767), true)
  }

  return bytes
}

function toBase64(data: Uint8Array): string {
  let binary = ''

  for (let i = 0; i < data.length; i += 1) {
    binary += String.fromCharCode(data[i])
  }

  return btoa(binary)
}

export class GrokRealtimeSession {
  readonly audio = new Audio()
  readonly sessionId: null | string = null
  activeDelegationId: null | string = null
  private ws: null | WebSocket = null
  private microphone: null | MediaStream = null
  private context: null | AudioContext = null
  private recorder: null | ScriptProcessorNode = null
  private source: null | MediaStreamAudioSourceNode = null
  private muteGain: null | GainNode = null
  private playback: null | AudioContext = null
  private nextPlayTime = 0
  private playing = new Set<AudioBufferSourceNode>()
  private closed = false
  private cancelStartup: null | (() => void) = null
  private seq = 0
  private transcripts: LiveTranscriptFragment[] = []
  private assistantSpeech = ''
  private transcriptTimer: null | number = null
  private pendingTranscript = ''
  private speechStopSeen = false
  private speechDispatched = false
  private acceptingHermesAudio = false
  private readonly handlers: VoiceLiveHandlers

  constructor(handlers: VoiceLiveHandlers, _owner?: unknown) {
    this.handlers = handlers
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  private send(data: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data))
    }
  }

  async start(_history: LiveHistoryMessage[]): Promise<void> {
    if (this.ws || this.closed) {
      throw new Error('Grok realtime session already started')
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: true }
    })

    if (this.closed) {
      stream.getTracks().forEach(track => track.stop())
      throw new Error('Grok realtime session closed during microphone startup')
    }
    this.microphone = stream

    try {
      const audio = new AudioContext()
      this.context = audio
      const source = audio.createMediaStreamSource(stream)
      const recorder = audio.createScriptProcessor(4096, 1, 1)
      const silence = audio.createGain()
      silence.gain.value = 0
      source.connect(recorder)
      recorder.connect(silence)
      silence.connect(audio.destination)
      this.source = source
      this.recorder = recorder
      this.muteGain = silence
      this.playback = new AudioContext({ sampleRate: OUTPUT_RATE })
      const ws = new WebSocket(ADDRESS)
      this.ws = ws
      await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('Grok realtime handshake timed out')), 14000)

        this.cancelStartup = () => {
          window.clearTimeout(timer)
          reject(new Error('Grok realtime session closed during startup'))
        }
        ws.onopen = () => { window.clearTimeout(timer); this.cancelStartup = null; resolve() }

        ws.onerror = () => { window.clearTimeout(timer); this.cancelStartup = null; reject(new Error('Grok realtime connection failed')) }

        ws.onclose = event => {
          window.clearTimeout(timer)
          this.cancelStartup = null
          reject(new Error('Grok realtime connection closed before opening'))
          if (this.closed) {return}

          if (event.code !== 1000) {this.handlers.onError('Grok realtime session disconnected', true)}
          this.finish('connection_lost')
        }
      })
      if (this.closed) {throw new Error('Grok realtime session closed during startup')}
      ws.onmessage = event => this.handleEvent(String(event.data))
      // A dedicated Grok voice session, with upstream speech recognition, while
      // Hermes remains the only reasoning/tool backend.
      this.send({
        type: 'session.update',
        session: {
          voice: 'eve',
          turn_detection: { type: 'server_vad' },
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: INPUT_RATE },
              transcription: { model: 'grok-transcribe' }
            },
            output: { format: { type: 'audio/pcm', rate: OUTPUT_RATE } }
          },
          instructions: 'You are the voice for Hermes. Hermes is the only agent that answers user requests or uses tools. Do not answer users directly. Only voice the text generated by Hermes.'
        }
      })

      recorder.onaudioprocess = event => {
        if (!this.connected || (this.ws?.bufferedAmount ?? Infinity) > MAX_BUFFERED) {return}
        const packet = pcmFromFloat(event.inputBuffer.getChannelData(0), audio.sampleRate)

        if (packet.byteLength) {this.send({ type: 'input_audio_buffer.append', audio: toBase64(packet) })}
      }

      await audio.resume()
      await this.playback.resume()
    } catch (e) {
      this.close()
      throw e
    }
  }

  private pushTranscript(speaker: 'assistant' | 'user', text: string): void {
    if (!text) {return}
    const now = performance.now()
    const fragment = { speaker, text, startMs: now, endMs: now }
    this.transcripts.push(fragment)

    if (this.transcripts.length > 500) {this.transcripts.splice(0, 250)}
    this.handlers.onTranscript?.(fragment)
  }

  private delegate(text: string): void {
    const clean = text.trim()

    if (!clean || this.speechDispatched) {return}
    this.speechDispatched = true
    this.pendingTranscript = ''
    this.pushTranscript('user', clean)
    const id = 'grok_' + String(++this.seq)
    this.activeDelegationId = id
    this.handlers.onDelegation(id, this.transcripts.slice(-75))
  }

  private settleSpeechTranscript(): void {
    if (this.transcriptTimer) {window.clearTimeout(this.transcriptTimer)}
    this.transcriptTimer = null

    if (!this.speechStopSeen || this.speechDispatched) {return}
    // Grok emits multiple "completed" STT hypotheses per utterance. Wait for
    // the final hypothesis after VAD stop before making ONE Hermes turn.
    this.transcriptTimer = window.setTimeout(() => {
      this.transcriptTimer = null

      if (this.speechStopSeen) {this.delegate(this.pendingTranscript)}
    }, 1200)
  }

  private playAudio(encoded: string): void {
    if (!this.playback || !encoded || encoded.length > MAX_AUDIO_BYTES * 2) {return}
    let binary: string

    try { binary = atob(encoded) } catch { return }

    if (binary.length < 2 || binary.length > MAX_AUDIO_BYTES) {return}
    const samples = Math.floor(binary.length / 2)
    const buffer = this.playback.createBuffer(1, samples, OUTPUT_RATE)
    const floats = buffer.getChannelData(0)

    for (let i = 0; i < samples; i += 1) {
      let value = binary.charCodeAt(i * 2) | (binary.charCodeAt(i * 2 + 1) << 8)

      if (value & 0x8000) {value -= 65536}
      floats[i] = value / 32768
    }

    const node = this.playback.createBufferSource()
    node.buffer = buffer
    node.connect(this.playback.destination)
    this.playing.add(node)
    const now = this.playback.currentTime
    const start = Math.max(now + 0.025, this.nextPlayTime)
    this.nextPlayTime = start + buffer.duration

    node.onended = () => {
      this.playing.delete(node)

      if (this.playing.size === 0) {this.handlers.onSpeakingChange?.(false)}
    }

    this.handlers.onSpeakingChange?.(true)
    node.start(start)
  }

  private interruptSpeech(): void {
    for (const node of this.playing) {
      try { node.stop() } catch { /* already finished */ }
    }

    this.playing.clear()
    this.nextPlayTime = 0
    this.handlers.onSpeakingChange?.(false)
  }

  private handleEvent(raw: string): void {
    let event: EventShape

    try { event = JSON.parse(raw) as EventShape } catch { return }

    switch (event.type) {
      case 'conversation.item.input_audio_transcription.completed':

      case 'input_audio_buffer.transcription.completed':
        this.pendingTranscript = event.transcript ?? event.text ?? this.pendingTranscript
        this.settleSpeechTranscript()

        break

      case 'conversation.item.input_audio_transcription.updated':
        // xAI emits the latest full transcript hypothesis, not a text delta.
        this.pendingTranscript = event.transcript ?? event.text ?? this.pendingTranscript
        this.settleSpeechTranscript()

        break

      case 'conversation.item.input_audio_transcription.delta':
        this.pendingTranscript += event.delta ?? ''
        this.settleSpeechTranscript()

        break

      case 'input_audio_buffer.speech_stopped':
        this.speechStopSeen = true
        this.settleSpeechTranscript()

        break

      // Do not delegate conversation.item.added or conversation.item.created:
      // those may arrive before the final speech transcription is available.

      case 'input_audio_buffer.speech_started':
        this.speechStopSeen = false
        this.speechDispatched = false
        this.pendingTranscript = ''

        if (this.transcriptTimer) {window.clearTimeout(this.transcriptTimer)}
        this.transcriptTimer = null

        if (this.acceptingHermesAudio || this.playing.size) {
          this.interruptSpeech()
          this.send({ type: 'response.cancel' })
          this.acceptingHermesAudio = false
        }

        break

      case 'response.created':
        // The voice agent is a transport: cancel unscripted model replies.
        if (!this.acceptingHermesAudio) {this.send({ type: 'response.cancel' })}

        break

      case 'response.output_audio.delta':

      case 'response.audio.delta':
        if (this.acceptingHermesAudio) {this.playAudio(event.delta ?? '')}

        break

      case 'response.output_audio_transcript.delta':
        if (this.acceptingHermesAudio) {this.assistantSpeech += event.delta ?? ''}

        break

      case 'response.done':
        if (this.acceptingHermesAudio && this.assistantSpeech.trim()) {
          this.pushTranscript('assistant', this.assistantSpeech)
        }

        this.acceptingHermesAudio = false
        this.assistantSpeech = ''

        break

      case 'error':
        this.handlers.onError(event.error?.message ?? event.error?.code ?? 'Grok realtime voice error', false)

        break

      default: break
    }
  }

  contextWindow(): LiveTranscriptFragment[] {
    return this.transcripts.slice(-75)
  }

  think(_id: null | string, _text: string): void {
    // Hermes tools run in the normal session; no autonomous Grok reply is requested.
  }

  speak(id: null | string, text: string): void {
    if (!text.trim() || !this.connected || id !== this.activeDelegationId) {return}
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 3500)
    this.acceptingHermesAudio = true
    this.send({
      type: 'conversation.item.create',
      item: {
        type: 'force_message',
        role: 'assistant',
        interruptible: true,
        content: [{ type: 'output_text', text: clean }]
      }
    })
  }

  instruct(text: string): void {
    this.send({ type: 'session.update', session: { instructions: text.slice(0, 1200) } })
  }

  setMuted(muted: boolean): void {
    for (const track of this.microphone?.getAudioTracks() ?? []) {track.enabled = !muted}
  }

  close(): void { this.finish('close_requested') }

  private finish(reason: string): void {
    if (this.closed) {return}
    this.closed = true
    this.cancelStartup?.()
    this.cancelStartup = null

    if (this.transcriptTimer) {window.clearTimeout(this.transcriptTimer)}
    this.transcriptTimer = null

    if (this.recorder) {this.recorder.onaudioprocess = null}
    this.recorder?.disconnect()
    this.source?.disconnect()
    this.muteGain?.disconnect()
    this.microphone?.getTracks().forEach(t => t.stop())
    this.ws?.close()
    this.interruptSpeech()
    void this.context?.close()
    void this.playback?.close()
    this.handlers.onClosed(reason, null)
  }
}
