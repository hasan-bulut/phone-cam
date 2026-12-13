import { useCallback, useEffect, useRef, useState } from 'react';

export interface AudioOutputDevice {
  deviceId: string;
  label: string;
  isVirtualCable?: boolean;
}

const VIRTUAL_CABLE_PATTERN =
  /cable input|vb-audio|voicemeeter.*input|virtual audio cable|line 1 \(virtual/i;

export function useAudioPlayer() {
  const ctxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const nextPlayTimeRef = useRef(0);
  const enabledRef = useRef(false);
  const gainRef = useRef(1.0);
  const lastVuEmitRef = useRef(0);
  const lastVuValueRef = useRef(0);

  const [monitorEnabled, setMonitorEnabled] = useState(false);
  const [gain, setGain] = useState(1.0);
  const [vuLevel, setVuLevel] = useState(0);
  const [outputDevices, setOutputDevices] = useState<AudioOutputDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('default');

  const refreshOutputDevices = useCallback(async () => {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const outs: AudioOutputDevice[] = all
        .filter((d) => d.kind === 'audiooutput')
        .map((d, idx) => {
          const label = d.label || (d.deviceId === 'default' ? 'System Default' : `Audio Output ${idx + 1}`);
          return {
            deviceId: d.deviceId,
            label,
            isVirtualCable: VIRTUAL_CABLE_PATTERN.test(label),
          };
        });
      setOutputDevices(outs);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshOutputDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshOutputDevices);
    return () => {
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshOutputDevices);
    };
  }, [refreshOutputDevices]);

  const ensureContext = useCallback(() => {
    if (!ctxRef.current) {
      const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      const gn = ctx.createGain();
      gn.gain.value = gainRef.current;
      gn.connect(ctx.destination);
      ctxRef.current = ctx;
      gainNodeRef.current = gn;
      nextPlayTimeRef.current = 0;
    }
    if (ctxRef.current.state === 'suspended') {
      void ctxRef.current.resume();
    }
    return ctxRef.current;
  }, []);

  const selectOutputDevice = useCallback(async (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    const ctx = ensureContext() as AudioContext & { setSinkId?: (id: string) => Promise<void> };
    if (typeof ctx.setSinkId === 'function') {
      try {
        await ctx.setSinkId(deviceId === 'default' ? '' : deviceId);
      } catch (err) {
        console.warn('setSinkId failed:', err);
      }
    }
  }, [ensureContext]);

  const toggleMonitor = useCallback((next: boolean) => {
    enabledRef.current = next;
    setMonitorEnabled(next);
    if (next) {
      const ctx = ensureContext();
      nextPlayTimeRef.current = ctx.currentTime + 0.03;
      if (selectedDeviceId !== 'default') {
        void selectOutputDevice(selectedDeviceId);
      }
    }
  }, [ensureContext, selectedDeviceId, selectOutputDevice]);

  const updateGain = useCallback((val: number) => {
    const clamped = Math.max(0, Math.min(2.5, val));
    gainRef.current = clamped;
    setGain(clamped);
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = clamped;
    }
  }, []);

  const feedAudioPacket = useCallback((pkt: { flags: number; data: Uint8Array }) => {
    const channels = (pkt.flags & 0x01) !== 0 ? 2 : 1;
    const totalSamples = Math.floor(pkt.data.byteLength / 2);
    const frames = Math.floor(totalSamples / channels);
    if (frames <= 0) return;

    const view = new DataView(pkt.data.buffer, pkt.data.byteOffset, pkt.data.byteLength);

    // Throttle VU meter state updates to ~15fps to avoid 50fps React re-render storms
    const nowMs = performance.now();
    if (nowMs - lastVuEmitRef.current >= 65) {
      lastVuEmitRef.current = nowMs;
      let sumSq = 0;
      for (let i = 0; i < totalSamples; i += 4) {
        const sample = view.getInt16(i * 2, true) / 32768;
        sumSq += sample * sample;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, totalSamples / 4));
      const nextVu = Math.min(100, Math.round(rms * 240));
      if (nextVu !== lastVuValueRef.current) {
        lastVuValueRef.current = nextVu;
        setVuLevel(nextVu);
      }
    }

    if (!enabledRef.current) return;

    const ctx = ensureContext();
    const audioBuf = ctx.createBuffer(channels, frames, 48000);
    for (let ch = 0; ch < channels; ch++) {
      const chanData = audioBuf.getChannelData(ch);
      for (let f = 0; f < frames; f++) {
        chanData[f] = view.getInt16((f * channels + ch) * 2, true) / 32768;
      }
    }

    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(gainNodeRef.current!);

    const now = ctx.currentTime;
    if (nextPlayTimeRef.current < now || nextPlayTimeRef.current > now + 0.25) {
      nextPlayTimeRef.current = now + 0.025;
    }
    src.start(nextPlayTimeRef.current);
    nextPlayTimeRef.current += audioBuf.duration;
  }, [ensureContext]);

  useEffect(() => {
    return () => {
      try {
        void ctxRef.current?.close();
      } catch {
        // ignore
      }
    };
  }, []);

  const detectedVirtualCable =
    outputDevices.find((d) => d.isVirtualCable) || null;

  const activateVirtualCable = useCallback(async () => {
    const cable = outputDevices.find((d) => d.isVirtualCable);
    if (!cable) return false;
    await selectOutputDevice(cable.deviceId);
    enabledRef.current = true;
    setMonitorEnabled(true);
    const ctx = ensureContext();
    nextPlayTimeRef.current = ctx.currentTime + 0.03;
    return true;
  }, [outputDevices, selectOutputDevice, ensureContext]);

  const resetVu = useCallback(() => {
    lastVuValueRef.current = 0;
    setVuLevel(0);
  }, []);

  return {
    monitorEnabled,
    toggleMonitor,
    gain,
    updateGain,
    vuLevel,
    resetVu,
    outputDevices,
    detectedVirtualCable,
    activateVirtualCable,
    selectedDeviceId,
    selectOutputDevice,
    refreshOutputDevices,
    feedAudioPacket,
  };
}
