export type EditorCapabilities = {
  ffmpeg: boolean;
  ffprobe: boolean;
  ffmpegVersion: string;
  encoder: string;
  encoderLabel: string;
  hardwareAccelerated: boolean;
};

export type FilmstripMeta = {
  filename: string;
  url: string;
  frameCount: number;
  frameWidth: number;
  frameHeight: number;
};

export type EditorMedia = {
  id: string;
  name: string;
  sourceType: 'upload' | 'run-video' | 'run-audio-video';
  sourceRunId?: string;
  filename: string;
  url: string;
  mime: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
  status: 'probing' | 'ready' | 'error';
  filmstrip?: FilmstripMeta | null;
  peaksFilename?: string;
  peaksUrl?: string;
  peaksHz?: number;
  addedAt: string;
};

export type VideoClip = {
  id: string;
  mediaId: string;
  sourceStart: number;
  sourceEnd: number;
  volume: number;
  muted: boolean;
};

export type DuckingMode = 'duck' | 'mute' | 'mix';

export type DubTake = {
  id: string;
  filename: string;
  audioUrl: string;
  duration: number;
  peaksFilename?: string;
  peaksUrl?: string;
  peaksHz?: number;
  text: string;
  voiceUri: string;
  voiceName: string;
  speechRate: number;
  loudnessRate: number;
  pitchRate: number;
  createdAt: string;
};

export type DubClip = {
  id: string;
  startTime: number;
  targetStart: number;
  targetEnd: number;
  trimStart: number;
  trimEnd: number;
  playbackRate: number;
  volume: number;
  muted: boolean;
  duckingMode: DuckingMode;
  duckingLevel: number;
  activeTakeId: string;
  takes: DubTake[];
  status: 'generating' | 'ready' | 'failed';
  jobId?: string;
  error?: string;
  pendingText?: string;
  pendingVoiceName?: string;
  createdAt: string;
};

export type ExportRecord = {
  id: string;
  label: string;
  filename: string;
  url: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  encoder: string;
  encoderLabel: string;
  smartCopy: boolean;
  status: 'exporting' | 'succeeded' | 'failed' | 'cancelled';
  progress: number;
  elapsedMs: number;
  error?: string;
  createdAt: string;
};

export type EditorProject = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  media: EditorMedia[];
  videoClips: VideoClip[];
  dubClips: DubClip[];
  exports: ExportRecord[];
};

export type EditorProjectSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  clipCount: number;
  dubCount: number;
  exportCount: number;
  duration: number;
  thumbnailUrl: string | null;
};

export type TimelineRange = {
  start: number;
  end: number;
};

export type EditorSelection =
  | { type: 'none' }
  | { type: 'video'; clipId: string }
  | { type: 'dub'; clipId: string };

export type EditorRefVoice = {
  id: string;
  uri: string;
  name: string;
  filename: string;
  url: string;
  mime: string;
  size: number;
  duration: number;
  source: 'upload' | 'extract';
  createdAt: string;
};

export type EditorSseEvent =
  | { type: 'export-progress'; projectId: string; exportId: string; progress: number }
  | { type: 'project-deleted'; projectId: string }
  | { type: 'ref-voices-updated'; refVoices: EditorRefVoice[] }
  | { type: string; projectId: string; project?: EditorProject };
