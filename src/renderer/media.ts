// Camera snapshots and screen recording, run inside the HUD on request from the main process.

export async function cameraFrames(count: number): Promise<{ mimeType: string; base64: string }[]> {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => setTimeout(r, 900)); // let exposure / white balance settle
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1024 / (video.videoWidth || 1024));
    canvas.width = Math.round((video.videoWidth || 1024) * scale);
    canvas.height = Math.round((video.videoHeight || 576) * scale);
    const g = canvas.getContext('2d')!;
    const out: { mimeType: string; base64: string }[] = [];
    for (let i = 0; i < Math.max(1, Math.min(6, count)); i++) {
      if (i) await new Promise((r) => setTimeout(r, 550));
      g.drawImage(video, 0, 0, canvas.width, canvas.height);
      out.push({ mimeType: 'image/jpeg', base64: canvas.toDataURL('image/jpeg', 0.85).split(',')[1] });
    }
    return out;
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}

let rec: MediaRecorder | null = null;
let streams: MediaStream[] = [];
let audioCtx: AudioContext | null = null;

export async function recorderControl(action: string, audio: boolean, onChunk: (b: ArrayBuffer) => Promise<unknown>): Promise<string> {
  if (action === 'start') {
    if (rec) throw new Error('Already recording.');
    const display = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: true });
    streams = [display];
    const tracks: MediaStreamTrack[] = [...display.getVideoTracks()];
    const sys = display.getAudioTracks();
    let mic: MediaStream | null = null;
    if (audio) { try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); streams.push(mic); } catch { /* no mic */ } }
    if (sys.length || mic) {
      audioCtx = new AudioContext();
      const dest = audioCtx.createMediaStreamDestination();
      if (sys.length) audioCtx.createMediaStreamSource(new MediaStream(sys)).connect(dest);
      if (mic) audioCtx.createMediaStreamSource(mic).connect(dest);
      tracks.push(...dest.stream.getAudioTracks());
    }
    const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) => MediaRecorder.isTypeSupported(m))!;
    rec = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    let queue = Promise.resolve() as Promise<unknown>;
    rec.ondataavailable = (e) => { if (e.data.size) queue = queue.then(async () => onChunk(await e.data.arrayBuffer())); };
    (rec as any).__flush = () => queue;
    display.getVideoTracks()[0].addEventListener('ended', () => { if (rec?.state !== 'inactive') rec?.stop(); });
    rec.start(1000);
    return 'recording';
  }
  if (!rec) throw new Error('Not recording.');
  if (action === 'pause') { rec.pause(); return 'paused'; }
  if (action === 'resume') { rec.resume(); return 'recording'; }
  // stop
  const r = rec;
  await new Promise<void>((resolve) => { r.addEventListener('stop', () => resolve(), { once: true }); if (r.state !== 'inactive') r.stop(); else resolve(); });
  await (r as any).__flush?.();
  streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  streams = [];
  audioCtx?.close();
  audioCtx = null;
  rec = null;
  return 'stopped';
}
