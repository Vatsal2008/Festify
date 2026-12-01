// Camera.jsx — the viewfinder. Reads QR codes from the rear camera with jsQR
// (loaded on demand: it is ~130 kB nobody needs until they open a scanner).
import { useEffect, useRef, useState } from 'react';

const SCAN_INTERVAL_MS = 110;
const MAX_WIDTH = 720;

export default function Camera({ onCode, paused }) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const trackRef = useRef(null);
  const onCodeRef = useRef(onCode);
  onCodeRef.current = onCode;
  const [state, setState] = useState('starting');   // starting | on | denied | unsupported
  const [torch, setTorch] = useState(false);
  const [torchOk, setTorchOk] = useState(false);

  useEffect(() => {
    let stream;
    let timer;
    let stopped = false;

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) { setState('unsupported'); return; }
      try {
        const [{ default: jsQR }, media] = await Promise.all([
          import('jsqr'),
          navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          }),
        ]);
        if (stopped) { media.getTracks().forEach((t) => t.stop()); return; }
        stream = media;
        const track = media.getVideoTracks()[0];
        trackRef.current = track;
        setTorchOk(!!track.getCapabilities?.().torch);

        const video = videoRef.current;
        video.srcObject = media;
        await video.play();
        setState('on');

        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        timer = setInterval(() => {
          if (video.readyState < 2 || video.videoWidth === 0) return;
          const scale = Math.min(1, MAX_WIDTH / video.videoWidth);
          const w = Math.round(video.videoWidth * scale);
          const h = Math.round(video.videoHeight * scale);
          if (canvas.width !== w) { canvas.width = w; canvas.height = h; }
          ctx.drawImage(video, 0, 0, w, h);
          const frame = ctx.getImageData(0, 0, w, h);
          const hit = jsQR(frame.data, w, h, { inversionAttempts: 'dontInvert' });
          if (hit?.data) onCodeRef.current(hit.data);
        }, SCAN_INTERVAL_MS);
      } catch (e) {
        if (!stopped) setState(e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'denied' : 'unsupported');
      }
    })();

    return () => {
      stopped = true;
      clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // Release the camera while the app is in the background; it drains the
  // battery and some phones refuse to share it with other apps.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (paused) v.pause(); else v.play?.().catch(() => {});
  }, [paused]);

  const toggleTorch = async () => {
    try {
      await trackRef.current.applyConstraints({ advanced: [{ torch: !torch }] });
      setTorch((t) => !t);
    } catch { /* not supported after all */ }
  };

  return (
    <div className="gate-camera">
      <video ref={videoRef} playsInline muted aria-label="Camera view" />
      <canvas ref={canvasRef} hidden />
      {state === 'on' && (
        <>
          <div className="gate-camera__frame" aria-hidden="true"><i /><i /><i /><i /><span /></div>
          {torchOk && (
            <button type="button" className="gate-camera__torch" onClick={toggleTorch} aria-pressed={torch}>
              {torch ? 'Light on' : 'Light'}
            </button>
          )}
        </>
      )}
      {state === 'starting' && <p className="gate-camera__msg">Starting camera…</p>}
      {state === 'denied' && (
        <p className="gate-camera__msg">
          Camera access is blocked. Allow it in your browser&apos;s site settings, then reload — or type a booking code below.
        </p>
      )}
      {state === 'unsupported' && (
        <p className="gate-camera__msg">This browser can&apos;t open the camera here. Camera scanning needs HTTPS — or type a booking code below.</p>
      )}
    </div>
  );
}
