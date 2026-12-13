import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { useBlocker } from '@tanstack/react-router';
import {
  createContactDraftSession,
  hasContactDraftForUser,
  useContactDraft,
  type ContactDraftFields,
  type ContactDraftInitial,
  type ContactDraftSession,
} from './contact-draft-store';
import type { ContactOutput } from './contacts-types';

export function readInitialContactDraft(userID: string, contactID: string): ContactDraftSession | undefined {
  const saved = useContactDraft.getState().session;
  if (!hasContactDraftForUser(saved, userID)) return undefined;
  if (contactID && saved!.contactID !== contactID) return undefined;
  return saved!;
}

export interface UseContactDraftGuardOptions {
  userID: string;
  contactID: string;
  activeBook: string;
  card: ContactOutput | undefined;
  etag: string;
  initialDraft: ContactDraftSession | undefined;
  onSelectContact: (contact: string) => void;
  setBookID: Dispatch<SetStateAction<string>>;
}

export interface ContactDraftGuard {
  mode: 'new' | 'edit' | undefined;
  setMode: (mode: 'new' | 'edit' | undefined, targetContactID?: string) => void;
  restoredDraft: ContactDraftSession | undefined;
  setRestoredDraft: Dispatch<SetStateAction<ContactDraftSession | undefined>>;
  seedInitial: ContactDraftInitial | undefined;
  setSeedInitial: Dispatch<SetStateAction<ContactDraftInitial | undefined>>;
  formRevision: number;
  bumpFormRevision: () => void;
  formDirtyRef: MutableRefObject<boolean>;
  leaving: (() => void) | undefined;
  navBlocked: boolean;
  trackDirty: (dirty: boolean) => void;
  clearDraft: () => void;
  guard: (action: () => void) => void;
  confirmLeaving: () => void;
  cancelLeaving: () => void;
  proceedNav: () => void;
  resetNav: () => void;
  handleDraftChange: (fields: ContactDraftFields) => void;
}

export function useContactDraftGuard({
  userID,
  contactID,
  activeBook,
  card,
  etag,
  initialDraft,
  onSelectContact,
  setBookID,
}: UseContactDraftGuardOptions): ContactDraftGuard {
  const [formRevision, setFormRevision] = useState(0);
  const [mode, setModeState] = useState<'new' | 'edit' | undefined>(() => initialDraft?.mode);
  const [editingContactID, setEditingContactID] = useState<string>(
    () => (initialDraft?.mode === 'edit' ? initialDraft.contactID : ''),
  );
  const [restoredDraft, setRestoredDraft] = useState<ContactDraftSession | undefined>(() => initialDraft);
  const [seedInitial, setSeedInitial] = useState<ContactDraftInitial | undefined>(undefined);
  const [prevContactID, setPrevContactID] = useState(contactID);

  // If the URL switches to a different Contact while this page stayed mounted
  // across a fast Pillar round trip (for example, jumping via Unified Search
  // before the other Pillar's lazy chunk committed), exit edit/new mode before
  // ContactForm mounts for the new Contact and overwrites the preserved draft.
  if (contactID !== prevContactID) {
    setPrevContactID(contactID);
    if (
      contactID &&
      (mode === 'new' || (mode === 'edit' && editingContactID && editingContactID !== contactID))
    ) {
      setModeState(undefined);
      setEditingContactID('');
      setRestoredDraft(undefined);
      setSeedInitial(undefined);
    }
  }

  const setMode = useCallback((nextMode: 'new' | 'edit' | undefined, targetContactID?: string) => {
    setModeState(nextMode);
    setEditingContactID(nextMode === 'edit' ? (targetContactID ?? contactID) : '');
  }, [contactID]);

  // Leaving a form for another Contact or cancelling asks first; switching to
  // another Pillar preserves the draft in `useContactDraft` without blocking.
  const formDirtyRef = useRef(Boolean(initialDraft?.dirty));
  const [leaving, setLeaving] = useState<() => void>();

  useEffect(() => {
    if (!mode) formDirtyRef.current = false;
  }, [mode]);

  const bumpFormRevision = useCallback(() => {
    setFormRevision((revision) => revision + 1);
  }, []);

  const trackDirty = useCallback((dirty: boolean) => {
    formDirtyRef.current = dirty;
  }, []);

  const clearDraft = useCallback(() => {
    formDirtyRef.current = false;
    setRestoredDraft(undefined);
    setSeedInitial(undefined);
    useContactDraft.getState().clear(userID);
  }, [userID]);

  useEffect(() => () => {
    useContactDraft.getState().clearIfClean(userID);
  }, [userID]);

  useEffect(() => {
    if (restoredDraft?.mode === 'edit' && restoredDraft.contactID && !contactID) {
      onSelectContact(restoredDraft.contactID);
    }
  }, [restoredDraft, contactID, onSelectContact]);

  // A saved draft comes back when the page opens without a Contact. That
  // includes a quick switch to another Pillar and back: if the other Pillar
  // has not rendered yet, this page stays mounted with its edit form open
  // while the URL loses the Contact, so the draft is restored here too.
  useEffect(() => {
    if (contactID || mode === 'new' || (mode === 'edit' && restoredDraft)) return;
    const saved = useContactDraft.getState().session;
    if (!hasContactDraftForUser(saved, userID)) return;
    if (mode && saved!.mode !== mode) return;
    setRestoredDraft(saved!);
    if (saved!.bookID) setBookID(saved!.bookID);
    setModeState(saved!.mode);
    setEditingContactID(saved!.mode === 'edit' ? saved!.contactID : '');
    formDirtyRef.current = saved!.dirty;
  }, [contactID, mode, restoredDraft, userID, setBookID]);

  function guard(action: () => void) {
    const saved = useContactDraft.getState().session;
    if (formDirtyRef.current || hasContactDraftForUser(saved, userID)) setLeaving(() => action);
    else action();
  }

  const navBlocker = useBlocker({
    // Switching Pillars preserves the draft without blocking; switching to
    // another Contact inside Contacts still asks before discarding edits.
    shouldBlockFn: ({ current, next }) => {
      if (!formDirtyRef.current || current.pathname !== next.pathname) return false;
      const currentContact = (current.search as { contact?: string }).contact ?? '';
      const nextContact = (next.search as { contact?: string }).contact ?? '';
      if (currentContact === nextContact) return false;
      const draftContact = useContactDraft.getState().session?.contactID ?? '';
      if (draftContact && nextContact === draftContact) return false;
      return true;
    },
    // Tab refresh/close warning runs at the workspace shell level so it stays
    // active even after switching to another Pillar.
    enableBeforeUnload: false,
    withResolver: true,
  });

  function confirmLeaving() {
    if (!leaving) return;
    const nextAction = leaving;
    clearDraft();
    setLeaving(undefined);
    nextAction();
  }

  function cancelLeaving() {
    setLeaving(undefined);
    if (!mode) {
      const saved = useContactDraft.getState().session;
      if (hasContactDraftForUser(saved, userID)) {
        setRestoredDraft(saved!);
        if (saved!.bookID) setBookID(saved!.bookID);
        if (saved!.mode === 'edit' && saved!.contactID) onSelectContact(saved!.contactID);
        else if (saved!.mode === 'new') onSelectContact('');
        setModeState(saved!.mode);
        setEditingContactID(saved!.mode === 'edit' ? saved!.contactID : '');
        formDirtyRef.current = saved!.dirty;
      }
    }
  }

  const navBlocked = navBlocker.status === 'blocked';

  function proceedNav() {
    if (navBlocker.status !== 'blocked') return;
    clearDraft();
    navBlocker.proceed();
  }

  function resetNav() {
    if (navBlocker.status !== 'blocked') return;
    navBlocker.reset();
  }

  const effectiveMode = mode === 'edit' && editingContactID && contactID && contactID !== editingContactID
    ? undefined
    : mode;

  const handleDraftChange = useCallback((fields: ContactDraftFields) => {
    const targetMode = effectiveMode ?? restoredDraft?.mode;
    if (!targetMode) return;
    const targetOriginal = targetMode === 'edit' ? (restoredDraft?.original ?? card) : undefined;
    const targetContactID = targetMode === 'edit' ? (restoredDraft?.contactID || contactID) : '';
    const targetEtag = targetMode === 'edit' ? (restoredDraft?.ifMatch || etag) : '';
    const targetBookID = restoredDraft?.bookID || activeBook;
    const current = useContactDraft.getState().session;
    if (
      current &&
      current.userID === userID &&
      current.mode === targetMode &&
      current.contactID === targetContactID
    ) {
      useContactDraft.getState().updateFields(userID, fields);
    } else {
      useContactDraft.getState().setSession(createContactDraftSession({
        userID,
        mode: targetMode,
        bookID: targetBookID,
        contactID: targetContactID,
        ifMatch: targetEtag,
        original: targetOriginal,
        fields,
      }));
    }
  }, [activeBook, card, contactID, effectiveMode, etag, restoredDraft, userID]);

  return {
    mode: effectiveMode,
    setMode,
    restoredDraft,
    setRestoredDraft,
    seedInitial,
    setSeedInitial,
    formRevision,
    bumpFormRevision,
    formDirtyRef,
    leaving,
    navBlocked,
    trackDirty,
    clearDraft,
    guard,
    confirmLeaving,
    cancelLeaving,
    proceedNav,
    resetNav,
    handleDraftChange,
  };
}
