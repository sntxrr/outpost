import { X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import {
  FilePreviewer,
  withPreviewQuery,
  type PreviewItem,
  type PreviewSource,
} from '../preview/file-previewer';
import { AddToTasksMenu, type TaskSurfaceNotice } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { contentItemURL, downloadItemURL } from './download';
import { derivedImageURL } from './thumbnails';
import { folderPath } from './views';

export function drivePreviewSource(userID: string): PreviewSource {
  return {
    queryKey: (kind) => ['drive', kind, userID],
    metadata: async (item, signal) =>
      requireData(
        await apiClient.GET('/api/v1/drive/items/{id}/metadata', {
          signal,
          params: {
            path: { id: item.id },
            query: item.hidden ? { show_hidden: true } : undefined,
          },
        }),
      ),
    contentURL: (item) => contentItemURL(item.id, item.hidden),
    mediaURL: (item, etag) => withPreviewQuery(contentItemURL(item.id, item.hidden), 'version', etag),
    downloadURL: (item) => downloadItemURL(item.id, item.hidden),
    derivedImageURL: (item, variant, etag) => derivedImageURL(item.id, !!item.hidden, variant, etag),
  };
}

export function DriveFilePreviewer({
  userID,
  items,
  active,
  onSelect,
  close,
}: {
  userID: string;
  items: PreviewItem[];
  active: PreviewItem;
  onSelect: (id: string) => void;
  close: () => void;
}) {
  const source = useMemo(() => drivePreviewSource(userID), [userID]);
  const [taskNotice, setTaskNotice] = useState<TaskSurfaceNotice | null>(null);
  const taskNoticeTimerRef = useRef<number | undefined>(undefined);

  const showTaskNotice = useCallback((notice: TaskSurfaceNotice) => {
    setTaskNotice(notice);
    if (taskNoticeTimerRef.current !== undefined) {
      window.clearTimeout(taskNoticeTimerRef.current);
    }
    taskNoticeTimerRef.current = window.setTimeout(() => {
      setTaskNotice(null);
      taskNoticeTimerRef.current = undefined;
    }, 8000);
  }, []);

  const dismissTaskNotice = useCallback(() => {
    setTaskNotice(null);
    if (taskNoticeTimerRef.current !== undefined) {
      window.clearTimeout(taskNoticeTimerRef.current);
      taskNoticeTimerRef.current = undefined;
    }
  }, []);

  useEffect(
    () => () => {
      if (taskNoticeTimerRef.current !== undefined) {
        window.clearTimeout(taskNoticeTimerRef.current);
      }
    },
    [],
  );

  return (
    <FilePreviewer
      mode="modal"
      testID="drive-lightbox"
      items={items}
      active={active}
      source={source}
      onSelect={onSelect}
      close={close}
      enableDetails
      formatLocation={folderPath}
      renderHeaderActions={({ item, containerEl, dismiss }) =>
        !item.hidden ? (
          <AddToTasksMenu
            userID={userID}
            target={{ kind: 'file', id: item.id, title: item.name }}
            variant="button"
            testID="drive-lightbox-add-to-tasks"
            portalContainer={containerEl}
            onBeforeNewTask={dismiss}
            onNotice={showTaskNotice}
          />
        ) : null
      }
      renderNoticeBanner={() =>
        taskNotice ? (
          <div className="drive-lightbox-task-notice" role="status" data-testid="drive-lightbox-task-notice">
            <div className="drive-lightbox-task-notice-text">
              <strong>{taskNotice.message}</strong>
              {taskNotice.detail && (
                <span className="drive-lightbox-task-notice-detail">{taskNotice.detail}</span>
              )}
            </div>
            <div className="drive-lightbox-task-notice-actions">
              {taskNotice.undo && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    const run = taskNotice.undo;
                    dismissTaskNotice();
                    run?.();
                  }}
                >
                  Undo
                </button>
              )}
              <button
                type="button"
                className="icon-button"
                aria-label="Dismiss notice"
                onClick={dismissTaskNotice}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : null
      }
      renderDetailsFooter={({ item, containerEl, dismiss }) =>
        !item.hidden ? (
          <LinkedTasksList
            userID={userID}
            kind="file"
            targetID={item.id}
            hideWhenEmpty={false}
            emptyText="No linked tasks."
            compact
            testID="drive-lightbox-linked-tasks"
            onNotice={showTaskNotice}
            headerAction={
              <AddToTasksMenu
                userID={userID}
                target={{ kind: 'file', id: item.id, title: item.name }}
                variant="compact"
                testID="drive-lightbox-details-add-to-tasks"
                portalContainer={containerEl}
                onBeforeNewTask={dismiss}
                onNotice={showTaskNotice}
              />
            }
          />
        ) : null
      }
    />
  );
}
