import { useCallback, useEffect, useRef, useState } from 'react';

interface TransformState {
  rotation: number;
  mirrorH: boolean;
  mirrorV: boolean;
}

interface PendingPacket {
  flags: number;
  timestampUs: number;
  data: Uint8Array;
}

function bytesEqual(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function useVideoDecoder(
  canvasRef: React.RefObject<HTMLCanvasElement>,
  transform: TransformState
) {
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configNalRef = useRef<Uint8Array | null>(null);
  const activeCodecRef = useRef<'h264' | 'hevc' | null>(null);
  const waitingKeyRef = useRef(true);
  const configuringRef = useRef(false);
  const configEpochRef = useRef(0);
  const pendingKeyRef = useRef<PendingPacket | null>(null);
  const transformRef = useRef(transform);
  const [decodedDimensions, setDecodedDimensions] = useState<{ width: number; height: number } | null>(null);
  const [decoderError, setDecoderError] = useState<string | null>(null);

  useEffect(() => {
    transformRef.current = transform;
  }, [transform]);

  const drawFrame = useCallback((frame: VideoFrame) => {
    const canvas = canvasRef.current;
    if (!canvas) {
      frame.close();
      return;
    }

    const { rotation, mirrorH, mirrorV } = transformRef.current;
    const rotated90 = rotation === 90 || rotation === 270;
    const targetW = rotated90 ? frame.displayHeight : frame.displayWidth;
    const targetH = rotated90 ? frame.displayWidth : frame.displayHeight;

    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
      setDecodedDimensions({ width: targetW, height: targetH });
    }

    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (ctx) {
      ctx.save();
      ctx.translate(targetW / 2, targetH / 2);
      if (rotation) {
        ctx.rotate((rotation * Math.PI) / 180);
      }
      ctx.scale(mirrorH ? -1 : 1, mirrorV ? -1 : 1);
      ctx.drawImage(frame, -frame.displayWidth / 2, -frame.displayHeight / 2);
      ctx.restore();
    }
    frame.close();
  }, [canvasRef]);

  const decodeChunkInternal = useCallback((pkt: PendingPacket, isKey: boolean) => {
    const dec = decoderRef.current;
    if (!dec || dec.state !== 'configured') return;

    if (waitingKeyRef.current) {
      if (!isKey) return;
      waitingKeyRef.current = false;
    }

    // Never drop individual P-frames mid-GOP (causes visual corruption/decoder errors);
    // on severe congestion, drop the remainder of the GOP cleanly until the next keyframe.
    if (dec.decodeQueueSize > 6 && !isKey) {
      waitingKeyRef.current = true;
      return;
    }

    let chunkBytes = pkt.data;
    if (isKey && configNalRef.current) {
      const merged = new Uint8Array(configNalRef.current.length + pkt.data.length);
      merged.set(configNalRef.current, 0);
      merged.set(pkt.data, configNalRef.current.length);
      chunkBytes = merged;
    }

    try {
      const chunk = new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: pkt.timestampUs,
        data: chunkBytes,
      });
      dec.decode(chunk);
    } catch {
      waitingKeyRef.current = true;
    }
  }, []);

  const configureDecoder = useCallback(async (codecKind: 'h264' | 'hevc', spsData?: Uint8Array) => {
    const epoch = ++configEpochRef.current;
    configuringRef.current = true;

    if (decoderRef.current) {
      try {
        decoderRef.current.close();
      } catch {
        // ignore
      }
      decoderRef.current = null;
    }

    if (typeof VideoDecoder === 'undefined') {
      configuringRef.current = false;
      setDecoderError('WebCodecs VideoDecoder is not available in this environment.');
      return;
    }

    let codecString = codecKind === 'hevc' ? 'hev1.1.6.L153.B0' : 'avc1.640033';
    if (codecKind === 'h264' && spsData) {
      const parsed = parseAvcCodecString(spsData);
      if (parsed) codecString = parsed;
    }

    const tryConfigs: VideoDecoderConfig[] = [
      { codec: codecString, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true },
      { codec: codecString, hardwareAcceleration: 'prefer-software', optimizeForLatency: true },
    ];
    if (codecKind === 'hevc') {
      tryConfigs.push(
        { codec: 'hvc1.1.6.L153.B0', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true },
        { codec: 'hvc1.1.6.L120.90', hardwareAcceleration: 'no-preference', optimizeForLatency: true }
      );
    }

    let chosenConfig: VideoDecoderConfig | null = null;
    for (const cfg of tryConfigs) {
      try {
        const support = await VideoDecoder.isConfigSupported(cfg);
        if (epoch !== configEpochRef.current) return; // superseded by newer configure/reset
        if (support.supported) {
          chosenConfig = cfg;
          break;
        }
      } catch {
        // try next
      }
    }

    if (epoch !== configEpochRef.current) return;
    if (!chosenConfig) {
      chosenConfig = { codec: codecString, optimizeForLatency: true };
    }

    try {
      const dec = new VideoDecoder({
        output: (frame) => drawFrame(frame),
        error: (err) => {
          setDecoderError(err.message);
          waitingKeyRef.current = true;
          // Once VideoDecoder hits an error its state becomes 'closed'; force clean recreate on next keyframe
          if (decoderRef.current === dec) {
            try {
              dec.close();
            } catch {
              // ignore
            }
            decoderRef.current = null;
          }
        },
      });
      dec.configure(chosenConfig);
      decoderRef.current = dec;
      activeCodecRef.current = codecKind;
      waitingKeyRef.current = true;
      configuringRef.current = false;
      setDecoderError(null);

      // Immediately decode any keyframe that arrived while we were awaiting isConfigSupported
      const pending = pendingKeyRef.current;
      pendingKeyRef.current = null;
      if (pending) {
        decodeChunkInternal(pending, true);
      }
    } catch (err) {
      configuringRef.current = false;
      setDecoderError(err instanceof Error ? err.message : String(err));
    }
  }, [drawFrame, decodeChunkInternal]);

  const feedPacket = useCallback((pkt: PendingPacket) => {
    const isConfig = (pkt.flags & 0x01) !== 0;
    const isKey = (pkt.flags & 0x02) !== 0;
    const codecKind: 'h264' | 'hevc' = (pkt.flags & 0x04) !== 0 ? 'hevc' : 'h264';

    if (isConfig) {
      const configChanged = !bytesEqual(configNalRef.current, pkt.data);
      configNalRef.current = new Uint8Array(pkt.data);
      const needsReconfigure =
        configChanged ||
        activeCodecRef.current !== codecKind ||
        !decoderRef.current ||
        decoderRef.current.state === 'closed';
      if (needsReconfigure) {
        pendingKeyRef.current = null;
        void configureDecoder(codecKind, configNalRef.current);
      }
      return;
    }

    if (configuringRef.current) {
      // Buffer latest keyframe until async configure completes so stream starts on frame #1
      if (isKey) {
        pendingKeyRef.current = {
          flags: pkt.flags,
          timestampUs: pkt.timestampUs,
          data: new Uint8Array(pkt.data),
        };
      }
      return;
    }

    if (!decoderRef.current || decoderRef.current.state !== 'configured' || activeCodecRef.current !== codecKind) {
      if (isKey) {
        pendingKeyRef.current = {
          flags: pkt.flags,
          timestampUs: pkt.timestampUs,
          data: new Uint8Array(pkt.data),
        };
        void configureDecoder(codecKind, configNalRef.current || undefined);
      }
      return;
    }

    decodeChunkInternal(pkt, isKey);
  }, [configureDecoder, decodeChunkInternal]);

  const resetDecoder = useCallback(() => {
    configEpochRef.current++;
    configuringRef.current = false;
    pendingKeyRef.current = null;
    configNalRef.current = null;
    activeCodecRef.current = null;
    waitingKeyRef.current = true;
    setDecodedDimensions(null);
    setDecoderError(null);
    if (decoderRef.current) {
      try {
        decoderRef.current.close();
      } catch {
        // ignore
      }
      decoderRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => resetDecoder();
  }, [resetDecoder]);

  return { feedPacket, resetDecoder, decodedDimensions, decoderError };
}

function parseAvcCodecString(annexB: Uint8Array): string | null {
  for (let i = 0; i < annexB.length - 6; i++) {
    let startLen = 0;
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      startLen = 3;
    } else if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 0 && annexB[i + 3] === 1) {
      startLen = 4;
    }
    if (startLen > 0) {
      const nalType = annexB[i + startLen] & 0x1f;
      if (nalType === 7 && i + startLen + 3 < annexB.length) {
        const profile = annexB[i + startLen + 1].toString(16).padStart(2, '0');
        const compat = annexB[i + startLen + 2].toString(16).padStart(2, '0');
        const level = annexB[i + startLen + 3].toString(16).padStart(2, '0');
        return `avc1.${profile}${compat}${level}`;
      }
    }
  }
  return null;
}
