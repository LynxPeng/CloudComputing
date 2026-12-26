import type { Progress } from '@/shared/api/chunkUpload';
import { formatBytes } from '@/shared/domain/types';
import './upload.css';

export function UploadMeter({label,bytes,total,part}: Progress) {
  const percent = Math.floor(bytes / total * 1000) / 10;
  return <div className="upload-meter">
    <div><strong>{label}</strong><b>{percent}%</b></div>
    <progress aria-label={label} max={total} value={bytes}/>
    <div><span>{formatBytes(bytes)} / {formatBytes(total)}</span><span>{part}</span></div>
  </div>;
}
