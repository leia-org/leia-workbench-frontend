import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import axios from "axios";
import {
  Box,
  ButtonBase,
  Button,
  Stack,
  Typography,
  Skeleton,
  Chip,
  Tooltip,
} from "@mui/material";
import PersonOutlineIcon from "@mui/icons-material/PersonOutline";
import PublicOutlinedIcon from "@mui/icons-material/PublicOutlined";
import AddIcon from "@mui/icons-material/Add";
import ScienceOutlinedIcon from "@mui/icons-material/ScienceOutlined";
import { useAuth } from "../context";
import AdminLayout from "../components/admin/AdminLayout";
import MasterDetailLayout, {
  MasterDetailEmptyState,
} from "../components/admin/MasterDetailLayout";
import StatusDot from "../components/admin/StatusDot";
import { formatTimeAgo } from "../components/admin/RelativeTime";
import FilterButton, {
  type FilterGroup,
  type FilterState,
  type SortOption,
  type SortState,
} from "../components/admin/FilterButton";
import { useDebounce } from "../hooks/useDebounce";
import {
  getActivityReplicationBlocker,
  type ActivityLeiaRef,
  type ActivityOrchestration,
  type ActivityStage,
} from "../lib/activityStages";

interface ExperimentLeia extends ActivityLeiaRef {
  configuration: { mode: string };
}

interface Experiment {
  id: string;
  isPublished: boolean;
  name: string;
  leias: ExperimentLeia[];
  orchestration?: ActivityOrchestration;
  stages?: ActivityStage[];
  createdAt: string;
  updatedAt: string;
  user?: {
    name?: string;
    email?: string;
    id?: string;
  } | string | null;
}

type ExperimentSortField = "name" | "lastUpdated" | "created" | "#leias" | "status";

const isExperimentSortField = (field: string): field is ExperimentSortField =>
  field === "name" ||
  field === "lastUpdated" ||
  field === "created" ||
  field === "#leias" ||
  field === "status";

const getExperimentUserLabel = (experiment: Experiment) => {
  const owner = experiment.user ;
  return typeof owner === "object" ? owner?.email ?? "" : "";
};

const ActivityOwnershipIcon: React.FC<{ item: Experiment }> = ({ item }) => {
  const { user } = useAuth();
  const ownerId = typeof item.user === "string" ? item.user : item.user?.id;
  const isOwner = Boolean(user?.id && ownerId === user.id);
  const label = isOwner ? "Your activity" : "Public activity";
  return (
    <Tooltip title={label}>
      {isOwner ? (
        <PersonOutlineIcon color="action" role="img" aria-label={label} sx={{ flexShrink: 0 }} />
      ) : (
        <PublicOutlinedIcon color="action" role="img" aria-label={label} sx={{ flexShrink: 0 }} />
      )}
    </Tooltip>
  );
};

interface RowProps {
  item: Experiment;
  selected: boolean;
  onClick: () => void;
  showUser: boolean;
}

const ExperimentRow: React.FC<RowProps> = ({
  item,
  selected,
  onClick,
  showUser,
}) => {
  const modes = useMemo(
    () => [...new Set(item.leias.map((l) => l.configuration.mode))].join(", "),
    [item.leias]
  );
  const userLabel = getExperimentUserLabel(item);
  return (
    <ButtonBase
      onClick={onClick}
      aria-current={selected ? "page" : undefined}
      sx={{
        width: "100%",
        minHeight: 64,
        px: 2,
        py: 1.5,
        textAlign: "left",
        display: "flex",
        alignItems: "stretch",
        justifyContent: "space-between",
        borderBottom: "1px solid",
        borderColor: "divider",
        position: "relative",
        bgcolor: selected ? "surfaces.selected" : "transparent",
        "&:hover": {
          bgcolor: selected ? "surfaces.selected" : "surfaces.hover",
        },
        "&::before": selected
          ? {
              content: '""',
              position: "absolute",
              left: 0,
              top: 0,
              bottom: 0,
              width: 2,
              backgroundColor: "primary.main",
            }
          : {},
      }}
    >
      <Box sx={{ minWidth: 0, flex: 1, pr: 2 }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <StatusDot color={item.isPublished ? "success" : "neutral"} />
          <ActivityOwnershipIcon item={item} />
          <Typography
            variant="subtitle2"
            sx={{
              color: selected ? "primary.dark" : "text.primary",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {item.name}
          </Typography>
          {showUser && userLabel && (
            <Chip
              size="small"
              label={userLabel}
              sx={{
                height: 20,
                maxWidth: 160,
                flexShrink: 1,
                bgcolor: "surfaces.subtle",
                color: "text.secondary",
                borderRadius: 1,
                "& .MuiChip-label": {
                  px: 0.75,
                  fontSize: 11,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                },
              }}
            />
          )}
        </Box>
        <Typography
          variant="caption"
          sx={{
            display: "block",
            color: "text.secondary",
            mt: 0.5,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {item.leias.length} LEIA{item.leias.length === 1 ? "" : "s"}
          {modes ? ` · ${modes}` : ""}
        </Typography>
      </Box>
      <Box
        sx={{
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          justifyContent: "flex-end",
          gap: 0.5,
          flexShrink: 0,
        }}
      >
        <Typography variant="caption" sx={{ color: "text.disabled" }}>
          {formatTimeAgo(item.updatedAt)}
        </Typography>
      </Box>
    </ButtonBase>
  );
};

const DetailRow: React.FC<{ label: string; children: React.ReactNode }> = ({
  label,
  children,
}) => (
  <Box sx={{ display: "flex", py: 1, alignItems: "flex-start" }}>
    <Typography
      sx={{
        width: 140,
        flexShrink: 0,
        fontSize: 13,
        color: "text.secondary",
      }}
    >
      {label}
    </Typography>
    <Box sx={{ flex: 1, fontSize: 14, color: "text.primary", minWidth: 0 }}>
      {children}
    </Box>
  </Box>
);

const ExperimentDetail: React.FC<{
  item: Experiment;
  onOpen: () => void;
  showUser: boolean;
}> = ({ item, onOpen, showUser }) => {
  const modes = [
    ...new Set(item.leias.map((l) => l.configuration.mode)),
  ].join(", ");
  const userLabel = getExperimentUserLabel(item);
  const replicationBlocker = getActivityReplicationBlocker(item);
  return (
    <Box sx={{ p: 4, maxWidth: 880 }}>
      <Stack direction="row" spacing={1} alignItems="center">
        <ActivityOwnershipIcon item={item} />
      <Typography
        sx={{
          fontSize: 24,
          fontWeight: 600,
          letterSpacing: "-0.015em",
          color: "text.primary",
        }}
      >
        {item.name}
      </Typography>
      </Stack>
      <Box sx={{ mt: 1, display: "flex", alignItems: "center", gap: 1 }}>
        <Box
          sx={{
            display: "inline-flex",
            alignItems: "center",
            gap: 0.75,
            px: 1,
            py: 0.25,
            border: "1px solid",
            borderColor: item.isPublished ? "success.main" : "divider",
            color: item.isPublished ? "success.main" : "text.secondary",
            borderRadius: "999px",
            fontSize: 11,
            fontWeight: 500,
            bgcolor: item.isPublished
              ? "rgba(22,163,74,0.06)"
              : "transparent",
          }}
        >
          <StatusDot color={item.isPublished ? "success" : "neutral"} />
          {item.isPublished ? "Published" : "Unpublished"}
        </Box>
      </Box>

      <Box sx={{ mt: 4 }}>
        {showUser && userLabel && <DetailRow label="User">{userLabel}</DetailRow>}
        <DetailRow label="# LEIAs">{item.leias.length}</DetailRow>
        <DetailRow label="Modes">{modes || "—"}</DetailRow>
        <DetailRow label="Last updated">
          {formatTimeAgo(item.updatedAt)}
        </DetailRow>
        <DetailRow label="Created">
          {new Date(item.createdAt).toLocaleString()}
        </DetailRow>
      </Box>

      <Stack direction="column" gap={0.75} sx={{ mt: 4 }} alignItems="flex-start">
        <Tooltip title={replicationBlocker ?? ""}>
          <span>
            <Button
              variant="contained"
              startIcon={<AddIcon sx={{ fontSize: 16 }} />}
              onClick={onOpen}
              disabled={Boolean(replicationBlocker)}
            >
              Create Replication from this Experiment
            </Button>
          </span>
        </Tooltip>
        <Typography
          sx={{
            fontSize: 12,
            color: replicationBlocker ? "error.main" : "text.secondary",
          }}
        >
          {replicationBlocker ?? "opens the experiment preview to confirm and create"}
        </Typography>
      </Stack>
    </Box>
  );
};

export const Experiments: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { token, user } = useAuth();
  const isAdmin = user?.role === "admin";
  const [experiments, setExperiments] = useState<Experiment[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState(() => searchParams.get("search") ?? "");
  const debouncedSearch = useDebounce(search, 400);
  const [filters, setFilters] = useState<FilterState>(() => {
    const restored: FilterState = {};
    for (const [key, allowed] of [
      ["ownership", ["mine"]],
      ["published", ["published", "unpublished"]],
      ["modes", ["standard", "transcription"]],
    ] as const) {
      const selected = (searchParams.get(key) ?? "")
        .split(",")
        .filter((value) => (allowed as readonly string[]).includes(value));
      if (selected.length > 0) restored[key] = selected;
    }
    return restored;
  });
  const ownedOnly = filters.ownership?.includes("mine") ?? false;
  const activityRequestRef = useRef<AbortController | null>(null);
  const [sort, setSort] = useState<SortState>(() => {
    const [by, dir] = (searchParams.get("sort") ?? "").split(",");
    return isExperimentSortField(by) && (dir === "asc" || dir === "desc")
      ? { by, dir }
      : { by: "lastUpdated", dir: "desc" };
  });
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const nextCursorRef = useRef(nextCursor);
  nextCursorRef.current = nextCursor;
  const lastActivityIdRef = useRef<string | undefined>(undefined);
  const lastValueRef = useRef<string | number | boolean | undefined>(undefined);
  const isFetchingRef = useRef(false);
  const listContainerRef = useRef<HTMLDivElement | null>(null);

  const sortOptions: SortOption[] = useMemo(
    () => [
      { id: "name", label: "Name" },
      { id: "lastUpdated", label: "Last updated" },
      { id: "created", label: "Created" },
      { id: "#leias", label: "# LEIAs" },
      { id: "status", label: "Status" },
    ],
    []
  );

  const filterGroups: FilterGroup[] = useMemo(() => {
    return [
      {
        id: "ownership",
        label: "Ownership",
        options: [{ value: "mine", label: "My activities only" }],
      },
      {
        id: "published",
        label: "Status",
        singleSelect: true,
        options: [
          { value: "published", label: "Published" },
          { value: "unpublished", label: "Unpublished" },
        ],
      },
      {
        id: "modes",
        label: "Modes",
        options: [
          { value: "standard", label: "Standard" },
          { value: "transcription", label: "Transcription" },
        ],
      },
    ];
  }, []);

  useEffect(() => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      for (const key of ["search", "sort", "ownership", "published", "modes"]) {
        next.delete(key);
      }
      if (search) next.set("search", search);
      next.set("sort", `${sort.by},${sort.dir}`);
      for (const key of ["ownership", "published", "modes"]) {
        const selected = filters[key];
        if (selected?.length) next.set(key, selected.join(","));
      }
      return next;
    }, { replace: true });
  }, [filters, search, setSearchParams, sort]);

  const publishedFilter = filters.published ?? [];
  const published =
    publishedFilter.length === 1
      ? publishedFilter[0] === "published"
      : undefined;
  const standard = filters.modes?.includes("standard") ? true : undefined;
  const transcription = filters.modes?.includes("transcription") ? true : undefined;
  const sortField = isExperimentSortField(sort.by) ? sort.by : undefined;
  const buildParams = useCallback(
  (lastActivityId: string | null, lastValue?: string | number | boolean) => ({
    orderBy: sortField ? `${sortField},${sort.dir}` : undefined,
    lastActivityId: lastActivityId ?? undefined,
    lastValue,
    text: debouncedSearch.trim() || undefined,
    ownedOnly,
    published,      // true | false | undefined
    standard,       // true | undefined
    transcription,  // true | undefined
  }),
  [debouncedSearch, ownedOnly, published, standard, transcription, sortField, sort.dir]
);
  useEffect(() => {
    const controller = new AbortController();
    activityRequestRef.current = controller;
    setLoadingMore(false);
    setSelectedId(null);
    isFetchingRef.current = true;
    nextCursorRef.current = null;
    lastActivityIdRef.current = undefined;
    lastValueRef.current = undefined;
    setNextCursor(null);
    setExperiments([]);
    setLoading(true);

    const fetchExperiments = async () => {
      try {
        const response = await axios.get<{
          experiments: Experiment[];
          nextCursor: string | null;
          nextValue: string | number | boolean | null;
        }>(
          `${import.meta.env.VITE_APP_BACKEND}/api/v1/manager/experiments`,
          {
            headers: {
              Authorization: `Bearer ${tokenRef.current}`,
            },
            signal: controller.signal,
            params: {
              ...buildParams(null),
            },
          }
        );
        if (controller.signal.aborted) return;
        setExperiments(response.data.experiments);
        setNextCursor(response.data.nextCursor);
        nextCursorRef.current = response.data.nextCursor;
        lastActivityIdRef.current = response.data.nextCursor ?? undefined;
        lastValueRef.current = response.data.nextValue ?? undefined;
        if (response.data.experiments.length > 0) {
          setSelectedId(response.data.experiments[0].id);
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        if (axios.isAxiosError(error) && error.response?.status === 401) {
          setTimeout(() => navigate("/login"), 2000);
        } else {
          console.error("Failed to load experiments:", error);
        }
      } finally {
          if (!controller.signal.aborted) {
            setLoading(false);
            isFetchingRef.current = false;
          }
      }
    };

    fetchExperiments();
    return () => controller.abort();
  }, [navigate, debouncedSearch, tokenRef, ownedOnly, buildParams]);

  const loadMoreExperiments = useCallback(async () => {
    const controller = activityRequestRef.current;
    if (!controller || controller.signal.aborted) return;
    setLoadingMore(true);
    try {
      const response = await axios.get<{
        experiments: Experiment[];
        nextCursor: string | null;
        nextValue: string | number | boolean | null;
      }>(
        `${import.meta.env.VITE_APP_BACKEND}/api/v1/manager/experiments`,
        {
          headers: {
            Authorization: `Bearer ${tokenRef.current}`,
          },
          signal: controller.signal,
          params: buildParams(lastActivityIdRef.current ?? null, lastValueRef.current),
        }
      );
      if (controller.signal.aborted) return;
      setExperiments((prev) => [...prev, ...response.data.experiments]);
      setNextCursor(response.data.nextCursor);
      nextCursorRef.current = response.data.nextCursor;
      lastActivityIdRef.current = response.data.nextCursor ?? undefined;
      lastValueRef.current = response.data.nextValue ?? undefined;
    } catch (error: unknown) {
      if (controller.signal.aborted) return;
      if (axios.isAxiosError(error) && error.response?.status === 401) {
        setTimeout(() => navigate("/login"), 2000);
      } else {
        console.error("Failed to load more experiments:", error);
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoadingMore(false);
        isFetchingRef.current = false;
      }
    }
    }, [buildParams, navigate]);

      const handleListScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
      if (!nextCursorRef.current || isFetchingRef.current) return;

      const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
      if ((scrollTop + clientHeight) / scrollHeight >= 0.8) {
        isFetchingRef.current = true;
        void loadMoreExperiments();
      }
    }, [loadMoreExperiments]);

  const ensureListCanScroll = useCallback(() => {
    const container = listContainerRef.current;
    if (
      !container ||
      search.trim() !== debouncedSearch.trim() ||
      debouncedSearch.trim() ||
      !nextCursorRef.current ||
      isFetchingRef.current ||
      container.scrollHeight > container.clientHeight
    ) {
      return;
    }

    isFetchingRef.current = true;
    void loadMoreExperiments();
  }, [debouncedSearch, loadMoreExperiments, search]);

  useEffect(() => {
    const container = listContainerRef.current;
    if (!container) return;

    const resizeObserver = new ResizeObserver(() => {
      ensureListCanScroll();
    });
    resizeObserver.observe(container);
    ensureListCanScroll();

    return () => resizeObserver.disconnect();
  }, [ensureListCanScroll, experiments.length, loading]);

  const selected = useMemo(
    () => experiments.find((e) => e.id === selectedId) ?? null,
    [experiments, selectedId]
  );

  return (
    <AdminLayout title="Activities" flush>
      <MasterDetailLayout
        storageKey="adminMD:experiments.width"
        searchPlaceholder="Search experiments..."
        searchValue={search}
        onSearchChange={setSearch}
        onListScroll={handleListScroll}
        onListContainerChange={(element) => {
          listContainerRef.current = element;
          if (element) ensureListCanScroll();
        }}
        listHeaderActions={
          <FilterButton
            groups={filterGroups}
            value={filters}
            onChange={setFilters}
            sortOptions={sortOptions}
            sortValue={sort}
            onSortChange={setSort}
          />
        }
        isListEmpty={!loading && experiments.length === 0}
        emptyListMessage={
          search.trim() || Object.keys(filters).length > 0
            ? "No experiments match your search."
            : "No experiments yet."
        }
        list={
          loading
            ? Array.from({ length: 8 }).map((_, i) => (
                <ExperimentRowSkeleton key={i} />
              ))
            : (
                <>
                {experiments.map((exp) => (
                    <ExperimentRow
                      key={exp.id}
                      item={exp}
                      selected={exp.id === selectedId}
                      onClick={() => setSelectedId(exp.id)}
                      showUser={isAdmin}
                    />
                  ))}
                  {loadingMore && <ExperimentRowSkeleton />}
                </>
              )
        }
        detail={
          loading ? (
            <ExperimentDetailSkeleton />
          ) : selected ? (
            <ExperimentDetail
              item={selected}
              onOpen={() => navigate(`/experiments/${selected.id}`)}
              showUser={isAdmin}
            />
          ) : (
            <MasterDetailEmptyState
              icon={<ScienceOutlinedIcon sx={{ fontSize: 32 }} />}
              message="Pick an experiment on the left to create a new replication from it"
            />
          )
        }
      />
    </AdminLayout>
  );
};

const ExperimentRowSkeleton: React.FC = () => (
  <Box
    sx={{
      minHeight: 64,
      px: 2,
      py: 1.5,
      display: "flex",
      justifyContent: "space-between",
      borderBottom: "1px solid",
      borderColor: "divider",
    }}
  >
    <Box sx={{ flex: 1, pr: 2 }}>
      <Skeleton variant="text" width="55%" height={18} />
      <Skeleton
        variant="text"
        width="70%"
        height={14}
        sx={{ mt: 0.5 }}
      />
    </Box>
    <Skeleton variant="text" width={50} height={14} />
  </Box>
);

const ExperimentDetailSkeleton: React.FC = () => (
  <Box sx={{ p: 4, maxWidth: 880 }}>
    <Skeleton variant="text" width={260} height={32} />
    <Skeleton
      variant="rounded"
      width={92}
      height={22}
      sx={{ mt: 1, borderRadius: 999 }}
    />
    <Box sx={{ mt: 4 }}>
      {Array.from({ length: 4 }).map((_, i) => (
        <Box key={i} sx={{ display: "flex", py: 1 }}>
          <Skeleton variant="text" width={120} height={18} />
          <Skeleton
            variant="text"
            width="40%"
            height={18}
            sx={{ ml: 2 }}
          />
        </Box>
      ))}
    </Box>
    <Box sx={{ mt: 4 }}>
      <Skeleton variant="rounded" width={88} height={32} />
    </Box>
  </Box>
);
