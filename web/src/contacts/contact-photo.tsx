import { UserRound } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';
import './contacts.css';

const cropSize = 384;
const invalidPhoto = 'Choose a valid JPEG or PNG image.';
const maxSourceBytes = 10 * 1024 * 1024;
const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function ContactAvatar({ src, size, label, initials, style }: {
  src?: string; size: number; label?: string; initials?: string; style?: CSSProperties;
}) {
  const [failed, setFailed] = useState('');
  const photo = src && failed !== src;
  return (
    <span className="contact-avatar" data-initials={!photo && initials ? '' : undefined}
      style={{ ...style, inlineSize: size, blockSize: size, fontSize: size * .4 }}>
      {photo
        ? <img key={src} src={src} alt={label ?? ''} width={size} height={size} draggable={false} onError={() => setFailed(src)} />
        : initials ? <span aria-hidden="true">{initials}</span> : <UserRound size={size / 2} aria-hidden="true" />}
    </span>
  );
}

// ContactPhotoEditor shows the avatar; clicking it picks a photo when the
// Address Book takes photos.
export function ContactPhotoEditor({ src, hasPhoto, editable, onChange, initials, style }: {
  src?: string; hasPhoto: boolean; editable: boolean; onChange: (value: string) => void; initials?: string; style?: CSSProperties;
}) {
  const inputID = useId();
  const errorID = useId();
  const [file, setFile] = useState<File>();
  // Each pick opens its own crop dialog. Picking again right after a cancel
  // can reach React before the cancel's update renders, and a dialog that
  // stayed mounted would not open again.
  const [pick, setPick] = useState(0);
  const [error, setError] = useState('');
  return (
    <div className="contact-photo-editor">
      {editable ? <label className="contact-photo-pick" htmlFor={inputID}>
        <ContactAvatar src={src} size={88} label="Contact photo" initials={initials} style={style} />
        <span>{hasPhoto ? 'Replace photo' : 'Add photo'}</span>
        <input id={inputID} type="file" accept="image/jpeg,image/png,.jpg,.jpeg,.png"
          aria-invalid={error ? true : undefined} aria-describedby={error ? errorID : undefined}
          onChange={(event) => {
            const input = event.currentTarget;
            const selected = input.files?.[0];
            // Allow re-selecting the same file after a canceled or failed crop.
            input.value = '';
            if (selected) {
              setError('');
              setFile(selected);
              setPick((n) => n + 1);
            }
          }} />
      </label> : <ContactAvatar src={src} size={88} label="Contact photo" initials={initials} style={style} />}
      {error && <p id={errorID} role="alert">{error}</p>}
      {editable && hasPhoto && <button type="button" onClick={() => { onChange(''); setError(''); }}>Remove photo</button>}
      {file && (
        <PhotoCrop key={pick} file={file} onClose={() => setFile(undefined)} onUse={onChange} onError={setError} />
      )}
    </div>
  );
}

function photoDimensions(buffer: ArrayBuffer): { width: number; height: number } | undefined {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (pngSignature.every((byte, i) => byte === bytes[i])) {
    if (view.byteLength >= 24 && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452) {
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    return;
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return;
  // JPEG stores its dimensions in a Start of Frame segment, before scan data.
  let offset = 2;
  while (bytes[offset] === 0xff) {
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > view.byteLength) return;
    const length = view.getUint16(offset);
    if (length < 2 || offset + length > view.byteLength) return;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8) return;
      return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
    }
    offset += length;
  }
}

async function decodePhoto(file: File) {
  if (file.size > maxSourceBytes) throw new Error('Choose a JPEG or PNG image under 10 MiB.');
  const dimensions = photoDimensions(await file.arrayBuffer());
  if (!dimensions?.width || !dimensions.height) throw new Error(invalidPhoto);
  if (dimensions.width * dimensions.height > 40_000_000) {
    throw new Error('Resize the image to 40 megapixels or less, then try again.');
  }
  try {
    return await createImageBitmap(file);
  } catch {
    throw new Error(invalidPhoto);
  }
}

/**
 * The crop dialog: it opens on `file` and hands `onUse` a square JPEG data
 * URI, `size` pixels per side. A file that is not a usable JPEG or PNG closes
 * the dialog and reports why through `onError`. Mount it with a new `key` for
 * each picked file. User Settings uses it for the profile photo too.
 */
export function PhotoCrop({ file, size = cropSize, onUse, onClose, onError }: {
  file: File;
  size?: number;
  onUse: (photo: string) => void;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const titleID = useId();
  const [image, setImage] = useState<ImageBitmap>();
  const [zoom, setZoom] = useState(1);
  const [horizontal, setHorizontal] = useState(50);
  const [vertical, setVertical] = useState(50);
  // Keep the same square in the preview and the saved image.
  const side = image ? Math.min(image.width, image.height) / zoom : 0;
  const modal = usePhoneNativeDialog({
    open: true,
    onClose,
    dirty: zoom !== 1 || horizontal !== 50 || vertical !== 50,
  });

  useLayoutEffect(() => {
    const node = modal.dialogRef.current;
    if (node && !node.open) node.showModal();
  }, [modal.dialogRef]);
  useEffect(() => {
    let active = true;
    let bitmap: ImageBitmap | undefined;
    void decodePhoto(file).then((result) => {
      if (active) {
        bitmap = result;
        setImage(result);
      } else {
        result.close();
      }
    }).catch((error: Error) => {
      if (active) {
        onError(error.message);
        modal.closeDialog();
      }
    });
    return () => {
      active = false;
      bitmap?.close();
    };
  }, [file, onError, modal.closeDialog]);
  useLayoutEffect(() => {
    const context = canvas.current?.getContext('2d');
    if (!image || !context) return;
    const x = (image.width - side) * horizontal / 100;
    const y = (image.height - side) * vertical / 100;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, size, size);
    context.drawImage(image, x, y, side, side, 0, 0, size, size);
  }, [image, side, horizontal, vertical, size]);

  return (
    <dialog
      className={`contact-vcard-dialog contact-photo-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      {...modal.dialogProps}
    >
      {modal.isPhone && (
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="contact-photo-dialog-handle" />
      )}
      <div className="contact-native-sheet-body">
        <h2 id={titleID}>Crop photo</h2>
        {image ? (
          <>
            <canvas ref={canvas} width={size} height={size} role="img" aria-label="Crop preview" />
            <label>
              Zoom
              <input type="range" min="1" max="3" step=".05" value={zoom} onChange={(e) => setZoom(e.currentTarget.valueAsNumber)} />
            </label>
            <label>
              Horizontal position
              <input type="range" min="0" max="100" value={horizontal} disabled={image.width === side}
                onChange={(e) => setHorizontal(e.currentTarget.valueAsNumber)} />
            </label>
            <label>
              Vertical position
              <input type="range" min="0" max="100" value={vertical} disabled={image.height === side}
                onChange={(e) => setVertical(e.currentTarget.valueAsNumber)} />
            </label>
          </>
        ) : <p role="status">Loading photo…</p>}
        <div className="contact-photo-crop-actions">
          <button type="button" autoFocus onClick={modal.closeDialog}>Cancel</button>
          <button type="button" disabled={!image} onClick={() => {
            const node = canvas.current;
            if (!node) return;
            onUse(node.toDataURL('image/jpeg', 0.9));
            modal.closeDialog();
          }}>Use crop</button>
        </div>
      </div>
    </dialog>
  );
}
