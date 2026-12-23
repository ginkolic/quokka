// Shared mobile shell navigation state (PRODUCT 6, DESIGN 2): coordinates the home page, the
// one-handed bottom navigation sheet, and active screen context for background event pills.
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import type { GestureType } from 'react-native-gesture-handler';
import type { HomePage } from '../lib/mobile-events.ts';

export interface HomePageRequest {
  seq: number;
  page: HomePage;
}

interface MobileNavContextValue {
  activePage: HomePage;
  setActivePage: (page: HomePage) => void;
  pageRequest: HomePageRequest | undefined;
  requestHomePage: (page: HomePage) => void;
  activeTaskId: string | undefined;
  setActiveTaskId: (id: string | undefined) => void;
  sheetOpen: boolean;
  openSheet: () => void;
  closeSheet: () => void;
  /** Ref to the home Left Desk pan gesture so scrolled horizontal tables/code can block it. */
  deskPanRef: MutableRefObject<GestureType | undefined>;
}

const MobileNavContext = createContext<MobileNavContextValue | undefined>(undefined);

export function MobileNavProvider({ children }: { children: ReactNode }) {
  const [activePage, setActivePage] = useState<HomePage>('chat');
  const [pageRequest, setPageRequest] = useState<HomePageRequest | undefined>();
  const [activeTaskId, setActiveTaskId] = useState<string | undefined>();
  const [sheetOpen, setSheetOpen] = useState(false);
  const seqRef = useRef(0);
  const deskPanRef = useRef<GestureType | undefined>(undefined);

  const requestHomePage = useCallback((page: HomePage) => {
    setActivePage(page);
    setPageRequest({
      seq: ++seqRef.current,
      page,
    });
  }, []);

  const openSheet = useCallback(() => setSheetOpen(true), []);
  const closeSheet = useCallback(() => setSheetOpen(false), []);

  const value = useMemo<MobileNavContextValue>(
    () => ({
      activePage,
      setActivePage,
      pageRequest,
      requestHomePage,
      activeTaskId,
      setActiveTaskId,
      sheetOpen,
      openSheet,
      closeSheet,
      deskPanRef,
    }),
    [activePage, pageRequest, requestHomePage, activeTaskId, sheetOpen, openSheet, closeSheet],
  );

  return <MobileNavContext.Provider value={value}>{children}</MobileNavContext.Provider>;
}

export function useMobileNav(): MobileNavContextValue {
  const ctx = useContext(MobileNavContext);
  if (!ctx) throw new Error('useMobileNav must be used inside MobileNavProvider');
  return ctx;
}

export function useMobileNavOptional(): MobileNavContextValue | undefined {
  return useContext(MobileNavContext);
}
