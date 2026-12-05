import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, errorMessage } from '@/lib/studio';

// 模块级已加载试听音频地址缓存（跨弹窗与工作台复用，二次点击 0ms 秒播）
const previewUrlCache = new Map<string, string>();

export function useVoicePreview() {
  const [loadingUri, setLoadingUri] = useState<string | null>(null);
  const [playingUri, setPlayingUri] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const requestSeqRef = useRef(0);

  const stop = useCallback(() => {
    requestSeqRef.current++;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    setLoadingUri(null);
    setPlayingUri(null);
  }, []);

  const toggle = useCallback(async (uri: string, directUrl?: string) => {
    if (!uri) return;
    if (playingUri === uri || loadingUri === uri) {
      stop();
      return;
    }
    stop();
    const seq = ++requestSeqRef.current;

    let url = directUrl || previewUrlCache.get(uri);
    if (!url) {
      setLoadingUri(uri);
      try {
        const res = await api<{ uri: string; url: string; cached: boolean }>('/api/voices/preview', {
          method: 'POST',
          body: { uri },
        });
        if (requestSeqRef.current !== seq) return;
        url = res.url;
        previewUrlCache.set(uri, url);
      } catch (error) {
        if (requestSeqRef.current === seq) {
          setLoadingUri(null);
          toast.error(errorMessage(error));
        }
        return;
      }
    }

    if (requestSeqRef.current !== seq || !url) return;
    setLoadingUri(null);

    const audio = new Audio(url);
    audioRef.current = audio;
    audio.onended = () => {
      if (audioRef.current === audio) {
        audioRef.current = null;
        setPlayingUri(null);
      }
    };
    audio.onerror = () => {
      if (audioRef.current === audio) {
        audioRef.current = null;
        setPlayingUri(null);
        previewUrlCache.delete(uri);
        toast.error('试听音频播放失败，请重试。');
      }
    };
    setPlayingUri(uri);
    try {
      await audio.play();
    } catch {
      if (audioRef.current === audio) {
        audioRef.current = null;
        setPlayingUri(null);
        toast.error('浏览器阻止了音频自动播放，请再次点击试听。');
      }
    }
  }, [loadingUri, playingUri, stop]);

  useEffect(() => () => { stop(); }, [stop]);

  return { loadingUri, playingUri, toggle, stop };
}
