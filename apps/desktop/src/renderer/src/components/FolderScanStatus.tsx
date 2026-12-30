import { LoadingSpinner } from './LoadingIndicator';
import '../styles/folder-scan.css';

export function FolderScanStatus({ count, unit }: { count: number; unit: string }) {
  return (
    <div className="weq-folder-scan-status" role="status">
      <LoadingSpinner size={15} />
      <span>
        扫描中，已发现 <span className="weq-number weq-number-inherit">{count}</span> {unit}
      </span>
    </div>
  );
}
