import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { FlashbarProps } from '@cloudscape-design/components/flashbar';
import {
  apiClient as defaultApiClient,
  type AuthMeResponse,
  type AwsAccount,
  type AwsRegion,
  type AwsScope,
  type RedshiftConsoleApiClient,
  type UserPreferences,
} from '@redshift-console/api-client';

export interface NotificationInput {
  type: 'success' | 'error' | 'warning' | 'info';
  header?: string;
  content: React.ReactNode;
}

export interface ConsoleContextValue {
  client: RedshiftConsoleApiClient;
  auth?: AuthMeResponse;
  authLoading: boolean;
  authError: unknown;
  isAuthenticated: boolean;
  effectivePermissions: string[];
  accounts: AwsAccount[];
  accountsLoading: boolean;
  regions: AwsRegion[];
  regionsLoading: boolean;
  preferences?: UserPreferences;
  scope?: AwsScope;
  selectedAccount?: AwsAccount;
  scopeVersion: number;
  switchAccount: (accountId: string) => Promise<void>;
  switchRegion: (region: string) => Promise<void>;
  signOut: () => Promise<void>;
  notifications: FlashbarProps.MessageDefinition[];
  addNotification: (input: NotificationInput) => void;
  dismissNotification: (id: string) => void;
}

const ConsoleContext = createContext<ConsoleContextValue | undefined>(undefined);

export interface ConsoleProviderProps {
  client?: RedshiftConsoleApiClient;
  children: React.ReactNode;
}

export const ConsoleProvider: React.FC<ConsoleProviderProps> = ({
  client = defaultApiClient,
  children,
}) => {
  const queryClient = useQueryClient();
  const location = useLocation();
  const [selectedAccountId, setSelectedAccountId] = useState<string | undefined>();
  const [selectedRegion, setSelectedRegion] = useState<string | undefined>();
  const [scopeVersion, setScopeVersion] = useState(0);
  const appliedUrlAccountRef = useRef<string | null>(null);
  const appliedUrlRegionRef = useRef<string | null>(null);
  const [notifications, setNotifications] = useState<
    FlashbarProps.MessageDefinition[]
  >([]);

  const { urlAccountId, urlRegion } = useMemo(() => {
    const params = new URLSearchParams(location.search);
    return {
      urlAccountId: params.get('accountId'),
      urlRegion: params.get('region'),
    };
  }, [location.search]);

  const dismissNotification = useCallback((id: string) => {
    setNotifications((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const addNotification = useCallback(
    (input: NotificationInput) => {
      const id = `notif-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setNotifications((prev) => [
        {
          id,
          type: input.type,
          header: input.header,
          content: input.content,
          dismissible: true,
          dismissLabel: 'Dismiss notification',
          onDismiss: () => dismissNotification(id),
        },
        ...prev.slice(0, 4),
      ]);
    },
    [dismissNotification],
  );

  const authQuery = useQuery({
    queryKey: ['auth', 'me'],
    queryFn: async ({ signal }) => {
      const res = await client.auth.me({ signal });
      if (res.data.csrfToken) {
        client.setCsrfToken(res.data.csrfToken);
      }
      return res.data;
    },
    retry: false,
    staleTime: 60_000,
  });

  const isAuthenticated = Boolean(authQuery.data?.user);

  const preferencesQuery = useQuery({
    queryKey: ['preferences', authQuery.data?.user.id],
    queryFn: async ({ signal }) => (await client.preferences.get({ signal })).data,
    enabled: isAuthenticated,
    staleTime: 60_000,
  });

  const accountsQuery = useQuery({
    queryKey: ['accounts', authQuery.data?.user.id],
    queryFn: async ({ signal }) => (await client.accounts.list({ signal })).data,
    enabled: isAuthenticated,
    staleTime: 60_000,
  });

  const accounts = accountsQuery.data ?? [];

  // Initialize selected account from authorized URL deep-link, preferences, or first active account
  useEffect(() => {
    if (!urlAccountId) {
      appliedUrlAccountRef.current = null;
    }
    if (accounts.length === 0) return;

    if (urlAccountId && urlAccountId !== appliedUrlAccountRef.current) {
      const authorizedFromUrl = accounts.find(
        (a) => a.id === urlAccountId && a.status !== 'DISABLED',
      );
      appliedUrlAccountRef.current = urlAccountId;
      if (authorizedFromUrl) {
        if (authorizedFromUrl.id !== selectedAccountId) {
          if (selectedAccountId) {
            void queryClient.cancelQueries({ queryKey: ['aws'] });
            queryClient.removeQueries({ queryKey: ['aws'] });
            setScopeVersion((v) => v + 1);
          }
          setSelectedAccountId(authorizedFromUrl.id);
          setSelectedRegion(undefined);
        }
        return;
      }
    }

    if (!selectedAccountId) {
      const preferred = preferencesQuery.data?.defaultAccountId;
      const validPreferred = accounts.find(
        (a) => a.id === preferred && a.status !== 'DISABLED',
      );
      const firstActive =
        accounts.find((a) => a.status !== 'DISABLED') ?? accounts[0];
      setSelectedAccountId((validPreferred ?? firstActive)?.id);
    }
  }, [
    accounts,
    preferencesQuery.data?.defaultAccountId,
    queryClient,
    selectedAccountId,
    urlAccountId,
  ]);

  const regionsQuery = useQuery({
    queryKey: ['accounts', selectedAccountId, 'regions'],
    queryFn: async ({ signal }) =>
      (await client.accounts.listRegions(selectedAccountId!, { signal })).data,
    enabled: isAuthenticated && Boolean(selectedAccountId),
    staleTime: 300_000,
  });

  const regions = regionsQuery.data ?? [];

  // Initialize selected region from authorized URL deep-link, preferences, or first supported region
  useEffect(() => {
    if (!urlRegion) {
      appliedUrlRegionRef.current = null;
    }
    if (regions.length === 0) return;
    const enabledSupported = regions.filter(
      (r) => r.enabled && r.serverlessSupported,
    );

    if (urlRegion && urlRegion !== appliedUrlRegionRef.current) {
      const validFromUrl = enabledSupported.find((r) => r.code === urlRegion);
      appliedUrlRegionRef.current = urlRegion;
      if (validFromUrl) {
        if (validFromUrl.code !== selectedRegion) {
          setSelectedRegion(validFromUrl.code);
        }
        return;
      }
    }

    const currentStillValid = enabledSupported.some(
      (r) => r.code === selectedRegion,
    );
    if (!currentStillValid) {
      const preferred =
        preferencesQuery.data?.defaultRegion ??
        accounts.find((a) => a.id === selectedAccountId)?.defaultRegion;
      const validPreferred = enabledSupported.find((r) => r.code === preferred);
      setSelectedRegion(validPreferred?.code ?? enabledSupported[0]?.code);
    }
  }, [
    regions,
    selectedRegion,
    selectedAccountId,
    accounts,
    preferencesQuery.data?.defaultRegion,
    urlRegion,
  ]);

  const performScopeTransition = useCallback(async () => {
    // 1. Cancel pending AWS resource requests
    await queryClient.cancelQueries({ queryKey: ['aws'] });
    // 2. Clear sensitive cached AWS resource data
    queryClient.removeQueries({ queryKey: ['aws'] });
    // 3. Increment scopeVersion so dependent forms reset cleanly
    setScopeVersion((v) => v + 1);
    // 4. Revalidate permissions
    await queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
  }, [queryClient]);

  const switchAccount = useCallback(
    async (accountId: string) => {
      if (accountId === selectedAccountId) return;
      await performScopeTransition();
      setSelectedAccountId(accountId);
      setSelectedRegion(undefined);
    },
    [selectedAccountId, performScopeTransition],
  );

  const switchRegion = useCallback(
    async (region: string) => {
      if (region === selectedRegion) return;
      await performScopeTransition();
      setSelectedRegion(region);
    },
    [selectedRegion, performScopeTransition],
  );

  const signOut = useCallback(async () => {
    try {
      await client.auth.logout();
    } finally {
      queryClient.clear();
      setSelectedAccountId(undefined);
      setSelectedRegion(undefined);
      window.location.assign('/login');
    }
  }, [client, queryClient]);

  const effectivePermissions = useMemo(() => {
    if (!authQuery.data) return [];
    const globalPerms = authQuery.data.permissions ?? [];
    const scopedPerms = selectedAccountId
      ? authQuery.data.accountPermissions?.[selectedAccountId] ?? []
      : [];
    return Array.from(new Set([...globalPerms, ...scopedPerms]));
  }, [authQuery.data, selectedAccountId]);

  const scope = useMemo<AwsScope | undefined>(() => {
    if (!selectedAccountId || !selectedRegion) return undefined;
    return { accountId: selectedAccountId, region: selectedRegion };
  }, [selectedAccountId, selectedRegion]);

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId),
    [accounts, selectedAccountId],
  );

  const value: ConsoleContextValue = {
    client,
    auth: authQuery.data,
    authLoading: authQuery.isLoading,
    authError: authQuery.error,
    isAuthenticated,
    effectivePermissions,
    accounts,
    accountsLoading: accountsQuery.isLoading,
    regions,
    regionsLoading: regionsQuery.isLoading,
    preferences: preferencesQuery.data,
    scope,
    selectedAccount,
    scopeVersion,
    switchAccount,
    switchRegion,
    signOut,
    notifications,
    addNotification,
    dismissNotification,
  };

  return (
    <ConsoleContext.Provider value={value}>{children}</ConsoleContext.Provider>
  );
};

export function useConsole(): ConsoleContextValue {
  const ctx = useContext(ConsoleContext);
  if (!ctx) {
    throw new Error('useConsole must be used inside a ConsoleProvider');
  }
  return ctx;
}
