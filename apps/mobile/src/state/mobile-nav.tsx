// Shared mobile shell navigation state (PRODUCT 6, DESIGN 2): coordinates the 2-page horizontal
// swipe home pager (Today | Tasks), the one-handed bottom navigation sheet, and active screen
// context for background event pills.
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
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
}

const MobileNavContext = createContext<MobileNavContextValue | undefined>(undefined);

export function MobileNavProvider({ children }: { children: ReactNode }) {
  const [activePage, setActivePage] = useState<HomePage>('today');
  const [pageRequest, setPageRequest] = useState<HomePageRequest | undefined>();
  const [activeTaskId, setActiveTaskId] = useState<string | undefined>();
  const [sheetOpen, setSheetOpen] = useState(false);
  const seqRef = useRef(0);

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
