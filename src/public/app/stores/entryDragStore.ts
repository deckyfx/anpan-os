import { create } from "zustand";
import { dropTargetProblem } from "../pages/files/drag";

/** A drop waiting for its confirmation: nothing moves until the user chooses. */
export interface PendingDrop {
  /** The dragged entries, in the order they are on screen. */
  paths: string[];
  /** The folder they were dropped on. */
  destination: string;
  /** Ctrl (or Option on a Mac) was held at the drop: Copy is the default answer, not Move. */
  copy: boolean;
}

interface EntryDragState {
  /**
   * The entries being dragged from the Files listing, or null when none are. The drag's own
   * data cannot be read until the drop, and every target needs it while the drag passes over,
   * to light up only where a drop is allowed.
   */
  dragging: string[] | null;
  /** A drop waiting for the confirm dialog. */
  pendingDrop: PendingDrop | null;
  startDrag: (paths: string[]) => void;
  endDrag: () => void;
  /**
   * The dragged entries were dropped on `destination`: ask before anything moves. Refused,
   * returning false, when no drag from this page is under way or the folder cannot take them.
   */
  requestDrop: (destination: string, copy: boolean) => boolean;
  /** The confirm dialog closed, whatever was chosen. */
  closeDrop: () => void;
}

/**
 * Drag-to-move in Files, shared by the listing and every drop target outside it (the address
 * bar's breadcrumbs, the side panel's bookmarks and drives), which are in other components.
 */
export const useEntryDragStore = create<EntryDragState>((set, get) => ({
  dragging: null,
  pendingDrop: null,

  startDrag: (paths) => set({ dragging: [...paths] }),

  endDrag: () => { if (get().dragging !== null) set({ dragging: null }); },

  requestDrop: (destination, copy) => {
    const paths = get().dragging;
    if (!paths || dropTargetProblem(paths, { path: destination, isDir: true })) return false;
    set({ dragging: null, pendingDrop: { paths, destination, copy } });
    return true;
  },

  closeDrop: () => set({ pendingDrop: null }),
}));
