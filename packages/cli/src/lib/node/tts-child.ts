// Native inference is isolated so pause, revocation and native crashes release memory promptly.
import { join } from 'node:path';
import type { Language } from './kokoro.js';
import { loadOfflineTts, type OfflineTts, speakOffline } from './offline-tts.js';
import { backgroundPriority } from './process-priority.js';
import { packageById } from './voices.js';

backgroundPriority();
let engine: { key: string; tts: OfflineTts } | undefined;
process.on(
  'message',
  (message: {
    id: number;
    pkg: string;
    text: string;
    sid: number;
    speed: number;
    language: Language;
  }) => {
    try {
      const pkg = packageById(message.pkg);
      const key = `${pkg.id}:${message.language}`;
      const at = Date.now();
      let loadMs = 0;
      if (engine?.key !== key) {
        engine = {
          key,
          tts: loadOfflineTts(pkg, join(process.argv[2]!, pkg.dir, pkg.root), message.language, 1),
        };
        loadMs = Date.now() - at;
      }
      const audio = speakOffline(
        engine.tts,
        message.text,
        message.sid,
        message.speed,
        message.language,
      );
      process.send?.({ id: message.id, ...audio, loadMs });
    } catch {
      process.send?.({ id: message.id, error: true });
    }
  },
);
