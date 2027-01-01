import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { getAreas, getSlots, getStudios, refreshSlots } from './api/client';
import type { Area, RawSlot, SlotsQuery, Studio } from './api/types';
import { buildCatalogIndex, hydrateSlots } from './lib/slotHydration';
import { SelectedStudioEmptyRow, StudioRow } from './components/StudioRow';
import { FilterSheet, defaultFilters } from './components/FilterSheet';
import type { FilterState } from './components/FilterSheet';
import { SearchConditionSheet } from './components/SearchConditionSheet';
import { contiguousSpan } from './components/TimeWindowPicker';
import { AreaSheet } from './components/AreaSheet';
import { SORT_OPTIONS, SortSheet } from './components/SortSheet';
import { MenuSheet } from './components/MenuSheet';
import { AlertConfirmSheet } from './components/AlertConfirmSheet';
import { BookingSurveySheet } from './components/BookingSurveySheet';
import { AlertsScreen } from './components/AlertsScreen';
import { alertConditionKey, buildAlertConditions, clearLegacyLocalAlerts } from './lib/alerts';
import type { AlertDraft, SavedAlert } from './lib/alerts';
import {
  createAlert,
  deleteAlert,
  fetchAlerts,
  onDeviceRegistered,
  replaceAlert,
} from './lib/notificationsApi';
import { ensurePushReady, onForegroundNotification, onNotificationTap } from './lib/pushDevice';
import { markResultsReadyForAnalytics, track } from './lib/analytics';
import { useBookingSurvey } from './lib/bookingSurvey';
import {
  buildAvailability,
  createRecommendationComparator,
  sortDateAvailabilityGroups,
  type DateAvailability,
  type StudioSortOption,
} from './lib/availability.js';
import { todayKst } from './lib/date';
import { formatTimeRangeLabel } from './lib/timeFormat';
import { loadFilters, saveFilters, markEntered } from './lib/prefs';
import { readEntrySearch } from './lib/entrySearch.js';
import { loadRecentStudioIds, recordRecentStudioSelections } from './lib/recentStudios';
import {
  buildAreaChipLabel,
  buildSelectedStudioChips,
  buildSelectedStudioEmptyItems,
  buildSelectedStudioLabel,
  buildSelectedStudios,
  buildStudioSearchMeta,
  buildStudioSearchSections,
  buildStudioSearchStats,
  buildVisibleGroups,
  filterStudiosByAreas,
} from './lib/studioSearch';
import { useFavorites } from './lib/useFavorites';
import { usePullToRefresh } from './lib/usePullToRefresh';

interface NativeBackState {
  alertDraftOpen: boolean;
  isMenuOpen: boolean;
  isFilterOpen: boolean;
  isConditionOpen: boolean;
  isAreaSheetOpen: boolean;
  isSortOpen: boolean;
  isStudioSearchOpen: boolean;
  isAlertsOpen: boolean;
  studioIds: number[];
}

const INITIAL_RENDERED_STUDIOS = 12;
const RENDERED_STUDIOS_BATCH = 12;
const DEFAULT_SORT = SORT_OPTIONS[0];

export function App() {
  const entryFilters = useMemo(() => readEntrySearch(window.location.search), []);
  const savedPrefs = useMemo(() => entryFilters ? null : loadFilters(), [entryFilters]);
  const [areas, setAreas] = useState<Area[]>([]);
  const [studios, setStudios] = useState<Studio[]>([]);
  const [studiosLoaded, setStudiosLoaded] = useState(false);
  const [slots, setSlots] = useState<RawSlot[]>([]);
  const [responseDates, setResponseDates] = useState<string[]>([]);
  const [searchSlots, setSearchSlots] = useState<RawSlot[]>([]);
  const [searchResponseDates, setSearchResponseDates] = useState<string[]>([]);
  const [filters, setFilters] = useState<FilterState>(entryFilters ?? savedPrefs?.filters ?? defaultFilters);
  // URL 조건이 없으면 같은 세션의 최근(TTL 이내) 조건을 복원한다.
  // 복원할 조건도 없으면 기본 필터(전체 지역)로 시작한다.
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [isConditionOpen, setIsConditionOpen] = useState(false);
  const [isAreaSheetOpen, setIsAreaSheetOpen] = useState(false);
  const [isStudioSearchOpen, setIsStudioSearchOpen] = useState(false);
  const [isAlertsOpen, setIsAlertsOpen] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [alertDraft, setAlertDraft] = useState<AlertDraft | null>(null);
  const [bookingSurvey, closeBookingSurvey] = useBookingSurvey();
  // 알림의 단일 소스는 서버 구독. 디바이스 등록이 끝나는 시점에 목록을 받아온다.
  const [alerts, setAlerts] = useState<SavedAlert[]>([]);
  const [favOnly, setFavOnly] = useState(false);
  const [sortOption, setSortOption] = useState<StudioSortOption>(DEFAULT_SORT.value);
  const [isSortOpen, setIsSortOpen] = useState(false);
  const [studioSearchQuery, setStudioSearchQuery] = useState('');
  const [recentStudioIds, setRecentStudioIds] = useState<number[]>(() => loadRecentStudioIds());
  const favorites = useFavorites({ enabled: favOnly || isStudioSearchOpen });
  const [error, setError] = useState<string | null>(null);
  const [areasError, setAreasError] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [loading, setLoading] = useState(true);
  const [searchLoading, setSearchLoading] = useState(false);
  const phoneRef = useRef<HTMLElement>(null);
  const nativeBackStateRef = useRef<NativeBackState>({
    alertDraftOpen: false,
    isMenuOpen: false,
    isFilterOpen: false,
    isConditionOpen: false,
    isAreaSheetOpen: false,
    isSortOpen: false,
    isStudioSearchOpen: false,
    isAlertsOpen: false,
    studioIds: [],
  });

  const rememberRecentStudioSelections = useCallback((studioIds: number[]) => {
    if (studioIds.length > 0) {
      setRecentStudioIds(recordRecentStudioSelections(studioIds));
    }
  }, []);

  function loadAreas() {
    setAreasError(false);
    getAreas()
      .then((r) => setAreas(r.areas))
      .catch(() => setAreasError(true));
  }

  function loadStudios() {
    getStudios()
      .then((r) => setStudios(r.studios))
      .catch(() => setStudios([]))
      .finally(() => setStudiosLoaded(true));
  }

  useEffect(() => {
    loadAreas();
    loadStudios();
  }, []);

  const refreshAlerts = useCallback(() => {
    fetchAlerts()
      .then((list) => {
        if (list) setAlerts(list);
      })
      .catch((err) => console.warn('[notify] 알림 목록 조회 실패', err));
  }, []);

  useEffect(() => {
    clearLegacyLocalAlerts();
    // 디바이스 등록(부팅 시 토큰 수신 포함)이 끝나면 서버 구독 목록을 받아온다.
    return onDeviceRegistered(refreshAlerts);
  }, [refreshAlerts]);

  useEffect(() => {
    // 알림 탭 → 알림이 가리키는 날짜·합주실 결과 화면으로 이동한다(콜드스타트 포함).
    return onNotificationTap((target) => {
      setIsSortOpen(false);
      setIsFilterOpen(false);
      setIsConditionOpen(false);
      setIsMenuOpen(false);
      setIsStudioSearchOpen(false);
      setIsAlertsOpen(false);
      setAlertDraft(null);
      setFavOnly(false);
      const date = target.date && target.date >= todayKst() ? target.date : null;
      setFilters((f) => ({
        ...f,
        dates: date ? [date] : f.dates,
        studioIds: target.studioId != null ? [target.studioId] : f.studioIds,
      }));
    });
  }, []);

  useEffect(() => {
    // 이번 실행에서 방문했음을 기록한다. 같은 세션 안에서의 새로고침은
    // 조건을 복원하지만, 콜드스타트(앱 재실행/새 탭)면 기본 필터로 다시 시작한다.
    markEntered();
    saveFilters(filters);
  }, [filters]);

  useEffect(() => {
    let canceled = false;
    setError(null);
    setLoading(true);
    getSlots(buildSlotsQuery(filters, { includeSelectedStudio: true }))
      .then((r) => {
        if (canceled) return;
        setSlots(r.slots);
        setResponseDates(r.dates);
        setUpdatedAt(new Date());
      })
      .catch(() => {
        if (!canceled) setError('예약 가능 시간을 불러오지 못했습니다');
      })
      .finally(() => {
        if (!canceled) setLoading(false);
      });

    return () => {
      canceled = true;
    };
  }, [
    filters.areaIds,
    filters.dates,
    filters.minDuration,
    filters.people,
    filters.studioIds,
    filters.timeWindows,
  ]);

  useEffect(() => {
    if (!isStudioSearchOpen) return;
    let canceled = false;
    setSearchLoading(true);
    getSlots(buildSlotsQuery(filters, { includeSelectedStudio: false }))
      .then((r) => {
        if (canceled) return;
        setSearchSlots(r.slots);
        setSearchResponseDates(r.dates);
      })
      .catch(() => {
        if (canceled) return;
        setSearchSlots([]);
        setSearchResponseDates([]);
      })
      .finally(() => {
        if (!canceled) setSearchLoading(false);
      });

    return () => {
      canceled = true;
    };
  }, [
    isStudioSearchOpen,
    filters.areaIds,
    filters.dates,
    filters.minDuration,
    filters.people,
    filters.timeWindows,
  ]);

  useEffect(() => {
    if (isStudioSearchOpen || filters.studioIds.length === 0) return;
    const hasUnrecordedSelection = filters.studioIds.some((studioId) => !recentStudioIds.includes(studioId));
    if (hasUnrecordedSelection) {
      rememberRecentStudioSelections(filters.studioIds);
    }
  }, [filters.studioIds, isStudioSearchOpen, recentStudioIds, rememberRecentStudioSelections]);

  // 세션 시작. 이 시각이 ms_since_open 의 기준점이 된다(lib/analytics.ts).
  const openTracked = useRef(false);
  useEffect(() => {
    if (openTracked.current) return;
    openTracked.current = true;
    track('app_open', {
      // 조건이 복원된 재방문인지. 첫 진입과 탐색 시간을 같이 놓고 보면 안 된다.
      restored: savedPrefs != null,
    });
  }, [savedPrefs]);

  // 조건 변경은 칩·팝오버·필터 시트·빠른 액션 등 호출 지점이 여럿이라 각각에 심으면 빠뜨리기 쉽다.
  // filters 상태 하나만 감시해 무엇이 바뀌었는지 기록한다.
  const prevFilters = useRef(filters);
  useEffect(() => {
    const before = prevFilters.current;
    if (before === filters) return;
    prevFilters.current = filters;

    const changed = (Object.keys(filters) as (keyof FilterState)[]).filter(
      (k) => JSON.stringify(before[k]) !== JSON.stringify(filters[k]),
    );
    if (changed.length === 0) return;

    track('filter_change', {
      changed,
      area_count: filters.areaIds.length,
      studio_count: filters.studioIds.length,
      date_count: filters.dates.length,
      time_window_count: filters.timeWindows.length,
      min_duration: filters.minDuration,
      people: filters.people,
      min_hourly_price: filters.minHourlyPrice,
      max_hourly_price: filters.maxHourlyPrice,
    });
  }, [filters]);

  function openStudioSearch() {
    setIsSortOpen(false);
    setIsFilterOpen(false);
    setIsConditionOpen(false);
    setIsMenuOpen(false);
    setIsAlertsOpen(false);
    setStudioSearchQuery('');
    setRecentStudioIds(loadRecentStudioIds());
    setIsStudioSearchOpen(true);
  }

  function openAreaSheet() {
    setIsSortOpen(false);
    setIsFilterOpen(false);
    setIsConditionOpen(false);
    setIsMenuOpen(false);
    setIsAreaSheetOpen(true);
  }

  function selectArea(areaId: number | null) {
    // 지역은 더 이상 진입 조건이 아니라 선택 사항이다. 결과를 본 사람 중 실제로 지역을
    // 좁히는 비율을 계속 보려고 여기서 센다.
    track('area_select', { area_count: areaId == null ? 0 : 1, all_areas: areaId == null });
    setFilters((f) => ({ ...f, areaIds: areaId == null ? [] : [areaId] }));
  }

  function openAlertsScreen() {
    setIsSortOpen(false);
    setIsFilterOpen(false);
    setIsConditionOpen(false);
    setIsMenuOpen(false);
    setIsStudioSearchOpen(false);
    setAlertDraft(null);
    setIsAlertsOpen(true);
  }

  async function confirmAlertDraft() {
    if (!alertDraft) return;
    const conditions = buildAlertConditions(alertDraft, filters);
    setAlertDraft(null);

    // 권한·토큰은 알림을 원한 이 시점에 확보한다. 못 받는 상태면 정직하게 알리고 만들지 않는다.
    const readiness = await ensurePushReady();
    if (readiness !== 'granted') {
      window.alert(
        readiness === 'unavailable'
          ? '빈자리 알림은 합주실 앱에서 받을 수 있어요.'
          : '알림 권한이 꺼져 있어 푸시를 받을 수 없어요. 기기 설정에서 알림을 허용해 주세요.',
      );
      return;
    }

    // 같은 조건의 알림이 이미 있으면 그대로 둔다(중복 구독 방지).
    const key = alertConditionKey(conditions);
    if (alerts.some((item) => alertConditionKey(item) === key)) return;

    try {
      const created = await createAlert(conditions);
      setAlerts((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      // 결과가 없을 때 알림 구독이 대안으로 기능하는지 보려면, 구독 성공만 세면 된다.
      track('alert_subscribe', { studio_count: totalStudios, from_empty: totalStudios === 0 });
    } catch (err) {
      console.warn('[notify] 알림 등록 실패', err);
      window.alert('알림 등록에 실패했어요. 잠시 후 다시 시도해 주세요.');
    }
  }

  async function updateSavedAlert(alert: SavedAlert) {
    // 서버에 PATCH 가 없어 새 구독 생성 후 옛 구독을 지운다. 실패하면 서버 상태로 되돌린다.
    try {
      const replaced = await replaceAlert(alert.id, alert);
      setAlerts((current) => current.map((item) => (item.id === alert.id ? replaced : item)));
    } catch (err) {
      console.warn('[notify] 알림 수정 실패', err);
      window.alert('알림 수정에 실패했어요. 잠시 후 다시 시도해 주세요.');
      refreshAlerts();
    }
  }

  async function deleteSavedAlert(alertId: number) {
    const previous = alerts;
    setAlerts((current) => current.filter((item) => item.id !== alertId));
    try {
      await deleteAlert(alertId);
    } catch (err) {
      // 서버에 구독이 남으면 푸시가 계속 오므로 실패를 알리고 목록을 되돌린다.
      console.warn('[notify] 알림 삭제 실패', err);
      window.alert('알림 삭제에 실패했어요. 잠시 후 다시 시도해 주세요.');
      setAlerts(previous);
      refreshAlerts();
    }
  }

  const closeStudioSearch = useCallback(({ rememberSelection = true }: { rememberSelection?: boolean } = {}) => {
    if (rememberSelection) rememberRecentStudioSelections(filters.studioIds);
    setIsStudioSearchOpen(false);
    setStudioSearchQuery('');
  }, [filters.studioIds, rememberRecentStudioSelections]);

  function toggleStudioSelection(studioId: number) {
    setFavOnly(false);
    setFilters((f) => {
      const selected = f.studioIds.includes(studioId);
      return {
        ...f,
        studioIds: selected
          ? f.studioIds.filter((id) => id !== studioId)
          : [...f.studioIds, studioId],
      };
    });
  }

  function removeStudioSelection(studioId: number) {
    setFilters((f) => ({
      ...f,
      studioIds: f.studioIds.filter((id) => id !== studioId),
    }));
  }

  function showAllStudios() {
    setFavOnly(false);
    setFilters((f) => (f.studioIds.length > 0 ? { ...f, studioIds: [] } : f));
    closeStudioSearch({ rememberSelection: false });
  }

  function toggleFavoritesFilter() {
    if (favOnly) {
      setFavOnly(false);
      return;
    }
    setFilters((f) => (f.studioIds.length > 0 ? { ...f, studioIds: [] } : f));
    setFavOnly(true);
  }

  function openAlertDraft(draft: AlertDraft) {
    setIsSortOpen(false);
    setIsFilterOpen(false);
    setIsConditionOpen(false);
    setIsMenuOpen(false);
    setAlertDraft(draft);
  }

  function openStudioAlert(studio: Studio, date: string) {
    openAlertDraft({ scope: 'studios', studios: [studio], dates: [date] });
  }

  function openCurrentConditionAlert(date: string) {
    if (filters.studioIds.length > 0 && selectedStudios.length > 0) {
      openAlertDraft({ scope: 'studios', studios: selectedStudios, dates: [date] });
      return;
    }
    openAlertDraft({ scope: 'search', dates: [date] });
  }

  // 슬롯 응답은 studio·room 메타를 슬롯마다 중복 전송하지 않도록 분리 중이라,
  // studios 카탈로그(방 포함)로 조인해 화면용 슬롯으로 하이드레이션한다.
  const catalogIndex = useMemo(() => buildCatalogIndex(studios), [studios]);
  const compareByRecommendation = useMemo(() => createRecommendationComparator(studios), [studios]);
  const hydratedSlots = useMemo(
    () => hydrateSlots(slots, catalogIndex.studioById, catalogIndex.roomById),
    [slots, catalogIndex],
  );
  const hydratedSearchSlots = useMemo(
    () => hydrateSlots(searchSlots, catalogIndex.studioById, catalogIndex.roomById),
    [searchSlots, catalogIndex],
  );

  const dateGroups = useMemo(
    () => buildAvailability(hydratedSlots, responseDates, filters.minDuration),
    [hydratedSlots, responseDates, filters.minDuration],
  );
  const searchDateGroups = useMemo(
    () => buildAvailability(hydratedSearchSlots, searchResponseDates, filters.minDuration),
    [hydratedSearchSlots, searchResponseDates, filters.minDuration],
  );

  const visibleGroups = useMemo(
    () => sortDateAvailabilityGroups(
      buildVisibleGroups(
        dateGroups,
        filters.studioIds,
        favOnly,
        favorites,
        filters.minHourlyPrice,
        filters.maxHourlyPrice,
      ),
      sortOption,
      compareByRecommendation,
    ),
    [
      dateGroups, favOnly, favorites, filters.maxHourlyPrice, filters.minHourlyPrice,
      filters.studioIds, sortOption, compareByRecommendation,
    ],
  );

  const totalStudios = visibleGroups.reduce((sum, g) => sum + g.studios.length, 0);
  const hasFavorites = favorites.size > 0;

  // 전국 결과를 한 번에 DOM 으로 만들면 노드가 4만 개를 넘고 이미지 요청과
  // 세션 리플레이 스냅샷도 함께 폭증한다. 첫 화면에 필요한 만큼만 렌더하고
  // 리스트 끝에 가까워질 때 다음 묶음을 붙인다.
  const resultRenderKey = [
    updatedAt?.getTime() ?? 0,
    filters.areaIds.join(','),
    filters.studioIds.join(','),
    filters.dates.join(','),
    filters.timeWindows.map((window) => `${window.from}-${window.to}`).join(','),
    filters.minDuration,
    filters.people,
    filters.minHourlyPrice,
    filters.maxHourlyPrice,
    favOnly,
    sortOption,
  ].join(':');
  const [renderWindow, setRenderWindow] = useState({ key: resultRenderKey, limit: INITIAL_RENDERED_STUDIOS });
  const renderedStudioLimit = renderWindow.key === resultRenderKey
    ? renderWindow.limit
    : INITIAL_RENDERED_STUDIOS;
  const renderedGroups = useMemo(
    () => limitStudioGroups(visibleGroups, renderedStudioLimit),
    [visibleGroups, renderedStudioLimit],
  );
  const renderedStudioCount = renderedGroups.reduce((sum, group) => sum + group.studios.length, 0);
  const hasMoreStudios = renderedStudioCount < totalStudios;

  useEffect(() => {
    setRenderWindow((current) => current.key === resultRenderKey
      ? current
      : { key: resultRenderKey, limit: INITIAL_RENDERED_STUDIOS });
  }, [resultRenderKey]);

  // 결과 노출. empty=true 비율이 곧 "결과 없음 도달률"이고, 조건 완화 유도 설계가
  // 작동하는지 판단하는 근거가 된다. 로딩 중 깜빡임은 세지 않고, 같은 결과 반복도 접는다.
  const lastResult = useRef<string | null>(null);
  useEffect(() => {
    if (loading || !studiosLoaded) return;

    const signature = `${totalStudios}:${visibleGroups.length}:${favOnly}`;
    if (lastResult.current === signature) return;
    lastResult.current = signature;

    track('results_shown', {
      studio_count: totalStudios,
      date_group_count: visibleGroups.length,
      empty: totalStudios === 0,
      fav_only: favOnly,
    });
    markResultsReadyForAnalytics();
  }, [loading, studiosLoaded, totalStudios, visibleGroups.length, favOnly]);

  const areaChipLabel = buildAreaChipLabel(areas, filters.areaIds);
  const areaNameById = useMemo(
    () => new Map(areas.map((area) => [area.id, area.name])),
    [areas],
  );
  const selectedAreaName =
    filters.areaIds.length > 0 ? areaNameById.get(filters.areaIds[0]) ?? '전체 지역' : '전체 지역';
  // 빈자리 검색의 합주실 선택 목록엔 온라인 예약 가능한 곳만 노출한다.
  // 전화예약 등 슬롯이 영영 안 잡히는 곳은 추후 별도 카탈로그 검색에서 다룬다.
  const bookableStudios = useMemo(
    () => studios.filter((s) => s.hasOnlineBooking !== false),
    [studios],
  );
  const searchableStudios = useMemo(
    () => filterStudiosByAreas(bookableStudios, filters.areaIds),
    [filters.areaIds, bookableStudios],
  );
  const selectedStudios = useMemo(
    () => buildSelectedStudios(filters.studioIds, studios, hydratedSlots),
    [filters.studioIds, hydratedSlots, studios],
  );
  const selectedStudioChips = useMemo(
    () => buildSelectedStudioChips(filters.studioIds, studios, hydratedSlots),
    [filters.studioIds, hydratedSlots, studios],
  );
  const selectedStudioSet = useMemo(() => new Set(filters.studioIds), [filters.studioIds]);
  const studioSearchStats = useMemo(() => buildStudioSearchStats(searchDateGroups), [searchDateGroups]);
  const studioSearchSections = useMemo(
    () =>
      buildStudioSearchSections({
        studios: searchableStudios,
        areaNameById,
        areaLabel: filters.areaIds.length > 0 ? areaChipLabel : null,
        favorites,
        query: studioSearchQuery,
        recentStudioIds,
      }),
    [
      areaChipLabel,
      areaNameById,
      favorites,
      filters.areaIds.length,
      recentStudioIds,
      searchableStudios,
      studioSearchQuery,
    ],
  );

  // 기본값에서 바꾼(지정한) 경우만 활성으로 표시한다.
  const conditionActive = filters.dates.length > 0
    || filters.timeWindows.length > 0
    || filters.minDuration !== defaultFilters.minDuration;
  const studioActive = filters.studioIds.length > 0;
  const sheetActive = filters.people !== defaultFilters.people
    || filters.minHourlyPrice !== defaultFilters.minHourlyPrice
    || filters.maxHourlyPrice !== defaultFilters.maxHourlyPrice;
  const favFilterActive = favOnly;

  const syncLabel = updatedAt ? formatUpdatedAt(updatedAt) : '–';

  nativeBackStateRef.current = {
    alertDraftOpen: alertDraft !== null,
    isMenuOpen,
    isFilterOpen,
    isConditionOpen,
    isAreaSheetOpen,
    isSortOpen,
    isStudioSearchOpen,
    isAlertsOpen,
    studioIds: filters.studioIds,
  };

  // 당겨서 새로고침: 화면에 보이는 합주실(결과로 떠 있는 곳 + 선택한 곳)만 재수집 대상.
  // 백엔드가 신선도·쿨다운·동시성을 제한하므로 id 목록만 넘긴다.
  const visibleStudioIds = useMemo(() => {
    const ids = new Set<number>();
    for (const group of visibleGroups) {
      for (const studio of group.studios) ids.add(studio.studio.id);
    }
    for (const studio of selectedStudios) ids.add(studio.id);
    return [...ids];
  }, [visibleGroups, selectedStudios]);

  // 현재 조건 그대로 슬롯만 다시 불러온다(재수집 요청 없음).
  const reloadSlots = useCallback(async () => {
    try {
      const r = await getSlots(buildSlotsQuery(filters, { includeSelectedStudio: true }));
      setSlots(r.slots);
      setResponseDates(r.dates);
      setUpdatedAt(new Date());
      setError(null);
    } catch {
      setError('예약 가능 시간을 불러오지 못했습니다');
    }
  }, [filters]);

  const handlePullRefresh = useCallback(async () => {
    // 보이는 곳을 즉시 재수집한 뒤, 같은 조건으로 슬롯을 다시 불러온다.
    // 재수집이 실패하거나 게이트에 막혀도 최신 슬롯 재조회는 시도한다.
    try {
      await refreshSlots(visibleStudioIds);
    } catch {
      // 무시: 아래에서 어차피 재조회한다.
    }
    await reloadSlots();
  }, [reloadSlots, visibleStudioIds]);

  useEffect(() => {
    // 앱을 보는 중 알림이 오면(iOS 배너와 별개로) 새 빈자리가 바로 보이게 슬롯을 갱신한다.
    // 방금 서버에서 변동이 감지된 것이므로 재수집 요청 없이 재조회만 한다.
    return onForegroundNotification(() => {
      void reloadSlots();
    });
  }, [reloadSlots]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;

    let listener: { remove: () => Promise<void> } | null = null;
    let canceled = false;

    void CapApp.addListener('backButton', (event) => {
      const state = nativeBackStateRef.current;

      if (state.alertDraftOpen) {
        setAlertDraft(null);
        return;
      }
      if (state.isMenuOpen) {
        setIsMenuOpen(false);
        return;
      }
      if (state.isFilterOpen) {
        setIsFilterOpen(false);
        return;
      }
      if (state.isConditionOpen) {
        setIsConditionOpen(false);
        return;
      }
      if (state.isAreaSheetOpen) {
        setIsAreaSheetOpen(false);
        return;
      }
      if (state.isSortOpen) {
        setIsSortOpen(false);
        return;
      }
      if (state.isStudioSearchOpen) {
        if (state.studioIds.length > 0) rememberRecentStudioSelections(state.studioIds);
        setIsStudioSearchOpen(false);
        setStudioSearchQuery('');
        return;
      }
      if (state.isAlertsOpen) {
        setIsAlertsOpen(false);
        return;
      }
      if (event.canGoBack) window.history.back();
    })
      .then((handle) => {
        if (canceled) {
          void handle.remove();
          return;
        }
        listener = handle;
      })
      .catch(() => {});

    return () => {
      canceled = true;
      if (listener) void listener.remove();
    };
  }, [rememberRecentStudioSelections]);

  const {
    ref: resultListRef,
    pull: pullDistance,
    progress: pullProgress,
    refreshing: isPullRefreshing,
    dragging: isPullDragging,
  } = usePullToRefresh<HTMLDivElement>({
    onRefresh: handlePullRefresh,
    disabled: loading,
  });
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  const loadMoreStudios = useCallback(() => {
    setRenderWindow((current) => ({
      key: resultRenderKey,
      limit: (current.key === resultRenderKey ? current.limit : INITIAL_RENDERED_STUDIOS)
        + RENDERED_STUDIOS_BATCH,
    }));
  }, [resultRenderKey]);

  useEffect(() => {
    if (!hasMoreStudios) return;
    if (typeof IntersectionObserver === 'undefined') {
      setRenderWindow({ key: resultRenderKey, limit: totalStudios });
      return;
    }
    const sentinel = loadMoreSentinelRef.current;
    const root = resultListRef.current;
    if (!sentinel || !root) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        loadMoreStudios();
      },
      { root, rootMargin: '600px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreStudios, loadMoreStudios, renderedStudioCount, resultListRef, resultRenderKey, totalStudios]);

  return (
    <main className="app-shell">
      <section className="phone-app" aria-label="예약 가능 시간 검색" ref={phoneRef}>
        {isAlertsOpen ? (
          <AlertsScreen
            alerts={alerts}
            areas={areas}
            studios={bookableStudios}
            onBack={() => setIsAlertsOpen(false)}
            onUpdate={updateSavedAlert}
            onDelete={deleteSavedAlert}
          />
        ) : isStudioSearchOpen ? (
          <div className="studio-search-screen">
            <header className="studio-search-top">
              <button className="search-back" aria-label="합주실 검색 닫기" onClick={() => closeStudioSearch()}>
                <BackIcon />
              </button>
              <label className="search-field">
                <SearchIcon />
                <input
                  value={studioSearchQuery}
                  onChange={(e) => setStudioSearchQuery(e.target.value)}
                  placeholder="합주실 이름으로 찾기"
                  autoFocus
                />
                {studioSearchQuery && (
                  <button className="search-clear" aria-label="검색어 지우기" onClick={() => setStudioSearchQuery('')}>
                    ×
                  </button>
                )}
              </label>
              <button className="search-cancel" onClick={() => closeStudioSearch()}>닫기</button>
            </header>

            {searchLoading && <div className="loading-bar" aria-hidden />}

            <div className="studio-search-results">
              {studioSearchSections.length === 0 ? (
                <div className="studio-search-empty-state">
                  <h2>등록된 합주실을 찾지 못했어요</h2>
                  <p>이름이나 지역을 조금 다르게 입력해보세요</p>
                </div>
              ) : (
                studioSearchSections.map((section) => (
                  <section className="studio-search-section" key={section.title}>
                    <h2>{section.title}</h2>
                    {section.items.map((studio) => (
                      <button
                        key={studio.id}
                        className={`studio-search-row${selectedStudioSet.has(studio.id) ? ' selected' : ''}`}
                        aria-pressed={selectedStudioSet.has(studio.id)}
                        onClick={() => toggleStudioSelection(studio.id)}
                      >
                        <span className="studio-search-row-main">
                          <span className="studio-search-row-name">{studio.name}</span>
                          <span className="studio-search-row-meta">
                            {buildStudioSearchMeta(
                              studio,
                              studioSearchStats.get(studio.id),
                              searchLoading,
                              areaNameById,
                              filters.areaIds,
                            )}
                          </span>
                        </span>
                        {selectedStudioSet.has(studio.id) && <span className="studio-search-selected">✓</span>}
                      </button>
                    ))}
                  </section>
                ))
              )}
            </div>

            <footer className="studio-search-actions">
              <button
                className="studio-search-reset"
                disabled={filters.studioIds.length === 0 && !favOnly}
                onClick={showAllStudios}
              >
                선택 해제
              </button>
              <button
                className="studio-search-apply"
                onClick={filters.studioIds.length > 0 ? () => closeStudioSearch() : showAllStudios}
              >
                {filters.studioIds.length > 0 ? `${filters.studioIds.length}곳 보기` : '전체 합주실 보기'}
              </button>
            </footer>
          </div>
        ) : (
          <>
            <header className="top-bar">
              <div className="top-bar-inner">
                <div className="top-bar-left">
                  <button
                    className="menu-toggle"
                    aria-label="메뉴"
                    aria-haspopup="dialog"
                    onClick={() => setIsMenuOpen(true)}
                  >
                    <MenuIcon />
                  </button>
                  <button type="button" className="area-title-button" aria-haspopup="dialog" onClick={openAreaSheet}>
                    <h1>
                      <span className="area-title-accent">{selectedAreaName}</span> 합주실
                    </h1>
                    <ChevronIcon />
                  </button>
                </div>
                <div className="top-bar-right">
                  <div className="sync-status">
                    <span className="fresh-dot" />
                    <span className="sync-label">{syncLabel}</span>
                  </div>
                  <div className="top-bar-actions">
                    <button
                      className={`search-toggle${studioActive ? ' active' : ''}`}
                      aria-pressed={studioActive}
                      aria-label="합주실 찾기"
                      onClick={openStudioSearch}
                    >
                      <SearchIcon />
                    </button>
                    <button
                      className={`fav-toggle${favFilterActive ? ' active' : ''}`}
                      aria-pressed={favFilterActive}
                      aria-label="즐겨찾기만 보기"
                      onClick={toggleFavoritesFilter}
                    >
                      <HeartChipIcon filled={favFilterActive} />
                    </button>
                  </div>
                </div>
              </div>
            </header>

            <div className={`chip-row${studioActive ? ' has-studio-chip' : ''}`}>
              <button
                className={`chip condition-chip${conditionActive ? ' active' : ''}`}
                aria-pressed={conditionActive}
                aria-haspopup="dialog"
                onClick={() => {
                  setIsSortOpen(false);
                  setIsFilterOpen(false);
                  setIsConditionOpen(true);
                }}
              >
                <CalendarChipIcon />
                <span>{buildConditionChipLabel(filters)}</span>
                <ChevronIcon />
              </button>
              <div className="chip-actions">
                <button className={`filter-button${sheetActive ? ' active' : ''}`} aria-pressed={sheetActive} aria-label="필터" onClick={() => setIsFilterOpen(true)}>
                  <FilterIcon />
                </button>
                <button
                  className={`sort-filter-button${sortOption !== DEFAULT_SORT.value ? ' active' : ''}${isSortOpen ? ' open' : ''}`}
                  aria-haspopup="dialog"
                  aria-expanded={isSortOpen}
                  aria-label={`정렬 기준: ${sortOptionLabel(sortOption)}`}
                  title={`정렬 기준: ${sortOptionLabel(sortOption)}`}
                  onClick={() => {
                    setIsFilterOpen(false);
                    setIsConditionOpen(false);
                    setIsSortOpen(true);
                  }}
                >
                  <SortIcon />
                </button>
              </div>
            </div>
            {studioActive && (
              <div className="studio-chip-row">
                {selectedStudioChips.map((studio) => (
                  <button
                    key={studio.id}
                    className="chip studio-chip active"
                    aria-label={`${studio.label} 필터 해제`}
                    onClick={() => removeStudioSelection(studio.id)}
                  >
                    <span>{studio.label}</span>
                    <RemoveChipIcon />
                  </button>
                ))}
              </div>
            )}
            {error && <div className="error-banner">{error}</div>}
            {loading && <div className="loading-bar" aria-hidden />}

            <div
              ref={resultListRef}
              className={`result-list${loading && (totalStudios > 0 || visibleGroups.length > 0) ? ' is-refreshing' : ''}`}
            >
              <div
                className="ptr-indicator"
                style={{
                  height: pullDistance,
                  transition: isPullDragging ? 'none' : 'height 0.22s ease',
                }}
                aria-hidden={pullDistance === 0}
              >
                <span
                  className={`ptr-spinner${isPullRefreshing ? ' spinning' : ''}`}
                  style={isPullRefreshing ? undefined : { transform: `rotate(${pullProgress * 270}deg)`, opacity: pullProgress }}
                />
              </div>
              {loading && totalStudios === 0 && visibleGroups.length === 0 ? (
                <SkeletonList />
              ) : favFilterActive && totalStudios === 0 ? (
                <FavoritesEmpty hasFavorites={hasFavorites} onShowAll={() => setFavOnly(false)} />
              ) : (
                <>
                  {visibleGroups.length === 0 ? (
                    <EmptyState
                      filters={filters}
                      selectedStudios={selectedStudios}
                      setFilters={setFilters}
                    />
                  ) : (
                    renderedGroups.map((group) => {
                      const selectedEmptyItems = studioActive
                        ? buildSelectedStudioEmptyItems({
                            selectedStudios,
                            visibleGroups: dateGroups.filter((dateGroup) => dateGroup.date === group.date),
                            areaNameById,
                            preferredAreaIds: filters.areaIds,
                          })
                        : [];
                      const hasBodyRows = group.studios.length > 0 || selectedEmptyItems.length > 0;

                      return (
                        <section className="date-section" key={group.date}>
                          {group.studios.map((studio) => (
                            <StudioRow
                              key={studio.studio.id}
                              studio={studio}
                              imageRoot={resultListRef.current}
                              prioritizeImage={studio === renderedGroups[0]?.studios[0]}
                            />
                          ))}
                          {selectedEmptyItems.map((item) => (
                            <SelectedStudioEmptyRow
                              key={item.studio.id}
                              studio={item.studio}
                              areaName={item.areaName}
                              imageRoot={resultListRef.current}
                              onCreateAlert={(studio) => openStudioAlert(studio, group.date)}
                              onRemove={removeStudioSelection}
                            />
                          ))}
                          {!hasBodyRows && favFilterActive ? (
                            <EmptyDay
                              message="이 날은 즐겨찾기한 곳이 비어 있어요"
                              minDuration={filters.minDuration}
                              setFilters={setFilters}
                              onCreateAlert={() => openCurrentConditionAlert(group.date)}
                            />
                          ) : !hasBodyRows ? (
                            <EmptyDay
                              message={filters.minHourlyPrice != null || filters.maxHourlyPrice != null
                                ? '이 날은 설정한 가격 범위에 맞는 곳이 없어요'
                                : undefined}
                              minDuration={filters.minDuration}
                              setFilters={setFilters}
                              onCreateAlert={() => openCurrentConditionAlert(group.date)}
                            />
                          ) : null}
                        </section>
                      );
                    })
                  )}
                  {hasMoreStudios && (
                    <div ref={loadMoreSentinelRef} className="result-load-sentinel">
                      <button type="button" className="result-load-more" onClick={loadMoreStudios}>
                        결과 더 보기
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}

        {isSortOpen && (
          <SortSheet
            value={sortOption}
            onClose={() => setIsSortOpen(false)}
            onChange={setSortOption}
          />
        )}

        {isConditionOpen && (
          <SearchConditionSheet
            filters={filters}
            resultCount={totalStudios}
            onClose={() => setIsConditionOpen(false)}
            onChange={setFilters}
          />
        )}

        {isFilterOpen && (
          <FilterSheet
            filters={filters}
            resultCount={totalStudios}
            onClose={() => setIsFilterOpen(false)}
            onChange={setFilters}
          />
        )}

        {isAreaSheetOpen && (
          <AreaSheet
            areas={areas}
            selectedAreaId={filters.areaIds[0] ?? null}
            error={areasError}
            onRetry={loadAreas}
            onClose={() => setIsAreaSheetOpen(false)}
            onSelect={selectArea}
          />
        )}

        {!isStudioSearchOpen && !isAlertsOpen && isMenuOpen && (
          <MenuSheet
            alertCount={alerts.length}
            onClose={() => setIsMenuOpen(false)}
            onOpenAlerts={openAlertsScreen}
          />
        )}
        {alertDraft && (
          <AlertConfirmSheet
            draft={alertDraft}
            filters={filters}
            areas={areas}
            onClose={() => setAlertDraft(null)}
            onConfirm={confirmAlertDraft}
          />
        )}
        {bookingSurvey && (
          <BookingSurveySheet survey={bookingSurvey} onClose={closeBookingSurvey} />
        )}
      </section>
    </main>
  );
}

function SkeletonList() {
  return (
    <div aria-busy="true" aria-label="불러오는 중">
      {[0, 1, 2].map((row) => (
        <div className="studio-row" key={row}>
          <div className="studio-head">
            <span className="skeleton sk-avatar" />
            <div className="studio-name-area">
              <span className="skeleton sk-title" />
              <span className="skeleton sk-sub" />
            </div>
            <span className="skeleton sk-price" />
          </div>
          <div className="studio-chips">
            <span className="skeleton sk-chip" />
            <span className="skeleton sk-chip" />
            <span className="skeleton sk-chip" />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyDay({
  message,
  minDuration,
  setFilters,
  onCreateAlert,
}: {
  message?: string;
  minDuration: number;
  setFilters: React.Dispatch<React.SetStateAction<FilterState>>;
  onCreateAlert: () => void;
}) {
  return (
    <div className="empty-day">
      <span>{message ?? `이 날은 연속 ${minDuration}시간이 안 돼요`}</span>
      <div className="empty-day-actions">
        {minDuration > 1 && (
          <button
            className="empty-day-secondary"
            onClick={() => setFilters((f) => ({ ...f, minDuration: (minDuration - 1) as FilterState['minDuration'] }))}
          >
            {minDuration - 1}시간으로 보기
          </button>
        )}
        <button className="inline-alert-button" aria-label="빈 자리 알림 받기" onClick={onCreateAlert}>
          <BellIcon />
          <span>알림</span>
        </button>
      </div>
    </div>
  );
}

function EmptyState({
  filters,
  selectedStudios,
  setFilters,
}: {
  filters: FilterState;
  selectedStudios: Studio[];
  setFilters: React.Dispatch<React.SetStateAction<FilterState>>;
}) {
  const suggestions: { label: string; apply: () => void }[] = [
    { label: '합주실 해제', apply: () => setFilters((f) => ({ ...f, studioIds: [] })) },
    { label: '지역 초기화', apply: () => setFilters((f) => ({ ...f, areaIds: [] })) },
    {
      label: `인원 ${filters.people} → ${Math.max(1, filters.people - 1)}명`,
      apply: () => setFilters((f) => ({ ...f, people: Math.max(1, f.people - 1) })),
    },
    { label: '시간 제한 해제', apply: () => setFilters((f) => ({ ...f, timeWindows: [] })) },
    {
      label: '가격 제한 해제',
      apply: () => setFilters((f) => ({ ...f, minHourlyPrice: null, maxHourlyPrice: null })),
    },
  ].filter((s) => {
    if (s.label === '합주실 해제' && filters.studioIds.length === 0) return false;
    if (s.label === '지역 초기화' && filters.areaIds.length === 0) return false;
    if (s.label.startsWith('인원') && filters.people <= 1) return false;
    if (s.label === '시간 제한 해제' && filters.timeWindows.length === 0) return false;
    if (s.label === '가격 제한 해제'
      && filters.minHourlyPrice == null
      && filters.maxHourlyPrice == null) return false;
    return true;
  });
  const studioLabel = buildSelectedStudioLabel(selectedStudios, filters.studioIds.length);

  return (
    <div className="empty-state">
      <div className="empty-icon">
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none">
          <circle cx="11" cy="11" r="7" stroke="#adb5bd" strokeWidth="2" />
          <path d="M20 20l-3.8-3.8" stroke="#adb5bd" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </div>
      <h2>{studioLabel ? `${studioLabel}에 빈 시간이 없어요` : '조건에 맞는 빈 시간이 없어요'}</h2>
      <p>
        {studioLabel ? (
          <>카탈로그에는 있지만 지금 조건에 맞는<br />예약 가능 시간이 없어요</>
        ) : (
          <>날짜·인원·시간·가격 조건을 조금만 넓히면<br />예약 가능한 시간이 나올 수 있어요</>
        )}
      </p>
      {suggestions.length > 0 && (
        <div className="empty-actions">
          {suggestions.map((s) => (
            <button key={s.label} onClick={s.apply}>{s.label}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function BellIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" style={{ display: 'block' }} aria-hidden>
      <path
        d="M18 15.5c-1-1.2-1.5-2.7-1.5-4.7V9.7a4.5 4.5 0 0 0-9 0v1.1c0 2-.5 3.5-1.5 4.7L5 17h14l-1-1.5z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M10 20a2.2 2.2 0 0 0 4 0" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M19.2 5.2v3M17.7 6.7h3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function HeartChipIcon({ filled }: { filled: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} style={{ display: 'block' }} aria-hidden>
      <path
        d="M12 20.5l-1.45-1.32C5.4 14.5 2 11.42 2 7.65 2 4.6 4.42 2.2 7.5 2.2c1.74 0 3.41.81 4.5 2.1 1.09-1.29 2.76-2.1 4.5-2.1 3.08 0 5.5 2.4 5.5 5.45 0 3.77-3.4 6.85-8.55 11.53L12 20.5z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FavoritesEmpty({ hasFavorites, onShowAll }: { hasFavorites: boolean; onShowAll: () => void }) {
  return (
    <div className="empty-state">
      <div className="empty-icon">
        <svg width="30" height="30" viewBox="0 0 24 24" fill="none">
          <path
            d="M12 20.5l-1.45-1.32C5.4 14.5 2 11.42 2 7.65 2 4.6 4.42 2.2 7.5 2.2c1.74 0 3.41.81 4.5 2.1 1.09-1.29 2.76-2.1 4.5-2.1 3.08 0 5.5 2.4 5.5 5.45 0 3.77-3.4 6.85-8.55 11.53L12 20.5z"
            stroke="#adb5bd"
            strokeWidth="2"
            strokeLinejoin="round"
          />
        </svg>
      </div>
      <h2>{hasFavorites ? '즐겨찾기한 곳이 지금은 비어 있어요' : '아직 즐겨찾기한 합주실이 없어요'}</h2>
      <p>
        {hasFavorites ? (
          <>즐겨찾은 합주실 중 이 조건에 맞는 빈 시간이<br />없어요. 날짜·시간을 넓혀보세요</>
        ) : (
          <>합주실 카드의 하트를 누르면 여기에 모여요.<br />자주 가는 곳을 저장해두고 빠르게 확인하세요</>
        )}
      </p>
      <div className="empty-actions">
        <button onClick={onShowAll}>전체 합주실 보기</button>
      </div>
    </div>
  );
}

function MenuIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" style={{ display: 'block' }} aria-hidden>
      <path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function FilterIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" style={{ display: 'block' }}>
      <path d="M3 6h18M6 12h12M10 18h4" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

function SortIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" style={{ display: 'block' }} aria-hidden>
      <path d="M8 5v14M5 8l3-3 3 3" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M16 19V5M13 16l3 3 3-3" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function BackIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" style={{ display: 'block' }} aria-hidden>
      <path d="M15 6l-6 6 6 6" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" style={{ display: 'block' }} aria-hidden>
      <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" />
      <path d="M20 20l-3.8-3.8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg className="chip-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M7 10l5 5 5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function RemoveChipIcon() {
  return (
    <svg className="chip-remove" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M7 7l10 10M17 7L7 17" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

function buildConditionChipLabel(filters: FilterState) {
  const datePart = formatCompactDate(filters.dates[0] ?? todayKst());
  const span = contiguousSpan(filters.timeWindows);
  const timePart = filters.timeWindows.length === 0 || (span?.from === '00:00' && span.to === '24:00')
    ? '아무때나'
    : span
      ? formatTimeRangeLabel(span.from, span.to)
      : `${filters.timeWindows.length}개 구간`;
  return `${datePart} · ${timePart} · ${filters.minDuration}시간`;
}

function formatCompactDate(date: string) {
  return `${date.slice(5, 7)}.${date.slice(8, 10)}`;
}

function CalendarChipIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden>
      <rect x="3" y="5" width="18" height="16" rx="3" stroke="currentColor" strokeWidth="2" />
      <path d="M8 3v4M16 3v4M3 10h18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function sortOptionLabel(value: StudioSortOption) {
  return SORT_OPTIONS.find((option) => option.value === value)?.label ?? DEFAULT_SORT.label;
}

function buildSlotsQuery(
  filters: FilterState,
  { includeSelectedStudio }: { includeSelectedStudio: boolean },
): SlotsQuery {
  return {
    dates: filters.dates,
    areaIds: filters.areaIds.length ? filters.areaIds : undefined,
    studioId: includeSelectedStudio && filters.studioIds.length === 1 ? filters.studioIds[0] : undefined,
    timeWindows: filters.timeWindows.length ? filters.timeWindows : undefined,
    minDuration: filters.minDuration > 1 ? filters.minDuration : undefined,
    minCapacity: filters.people > 1 ? filters.people : undefined,
  };
}

function formatUpdatedAt(date: Date) {
  const h = date.getHours();
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m} 업데이트`;
}

function limitStudioGroups(groups: DateAvailability[], limit: number): DateAvailability[] {
  const limited: DateAvailability[] = [];
  let remaining = limit;

  for (const group of groups) {
    if (group.studios.length === 0) {
      limited.push(group);
      continue;
    }
    if (remaining <= 0) break;

    const studios = group.studios.slice(0, remaining);
    limited.push({ ...group, studios });
    remaining -= studios.length;
    if (studios.length < group.studios.length) break;
  }

  return limited;
}
