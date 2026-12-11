import { useCallback, useEffect, useRef, useState } from 'react';

interface TransformState {
  rotation: number;
  mirrorH: boolean;
  mirrorV: boolean;
}

export function useVideoDecoder(
  canvasRef: React.RefObject<HTMLCanvasElement>,
  transform: TransformState
) {
  const decoderRef = useRef<VideoDecoder | null>(null);
  const configNalRef = useRef<Uint8Array | null>(null);
  const activeCodecRef = useRef<'h264' | 'hevc' | null>(null);
  const waitingKeyRef = useRef(true);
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

  const configureDecoder = useCallback(async (codecKind: 'h264' | 'hevc', spsData?: Uint8Array) => {
    if (decoderRef.current) {
      try {
        decoderRef.current.close();
      } catch {
        // ignore
      }
      decoderRef.current = null;
    }

    if (typeof VideoDecoder === 'undefined') {
      setDecoderError('WebCodecs VideoDecoder is not available in this environment.');
      return;
    }

    // Derive exact AVC profile/level from Annex-B SPS if available, otherwise use universal High L5.1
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
        if (support.supported) {
          chosenConfig = cfg;
          break;
        }
      } catch {
        // try next
      }
    }

    if (!chosenConfig) {
      chosenConfig = { codec: codecString, optimizeForLatency: true };
    }

    try {
      const dec = new VideoDecoder({
        output: (frame) => drawFrame(frame),
        error: (err) => {
          setDecoderError(err.message);
          waitingKeyRef.current = true;
        },
      });
      dec.configure(chosenConfig);
      decoderRef.current = dec;
      activeCodecRef.current = codecKind;
      waitingKeyRef.current = true;
      setDecoderError(null);
    } catch (err) {
      setDecoderError(err instanceof Error ? err.message : String(err));
    }
  }, [drawFrame]);

  const feedPacket = useCallback((pkt: { flags: number; timestampUs: number; data: Uint8Array }) => {
    const isConfig = (pkt.flags & 0x01) !== 0;
    const isKey = (pkt.flags & 0x02) !== 0;
    const codecKind: 'h264' | 'hevc' = (pkt.flags & 0x04) !== 0 ? 'hevc' : 'h264';

    if (isConfig) {
      configNalRef.current = new Uint8Array(pkt.data);
      if (activeCodecRef.current !== codecKind || !decoderRef.current || decoderRef.current.state === 'closed') {
        void configureDecoder(codecKind, pkt.data);
      }
      return;
    }

    if (!decoderRef.current || decoderRef.current.state !== 'configured' || activeCodecRef.current !== codecKind) {
      if (isKey) {
        void configureDecoder(codecKind, configNalRef.current || undefined);
      }
      return;
    }

    if (waitingKeyRef.current) {
      if (!isKey) return;
      waitingKeyRef.current = false;
    }

    // Drop delta frames if decoder queue builds up to preserve ultra-low latency
    if (decoderRef.current.decodeQueueSize > 3 && !isKey) {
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
      decoderRef.current.decode(chunk);
    } catch {
      waitingKeyRef.current = true;
    }
  }, [configureDecoder]);

  const resetDecoder = useCallback(() => {
    configNalRef.current = null;
    activeCodecRef.current = null;
    waitingKeyRef.current = true;
    setDecodedDimensions(null);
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
