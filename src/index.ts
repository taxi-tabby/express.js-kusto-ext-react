// To add `router.GET_REACT(...)` to IntelliSense, augment ExpressRouter in your activation file:
//   import type { ReactRouteOptions } from '@expressjs-kusto/react';
//   declare module '@lib/http/routing/expressRouter' {
//     interface ExpressRouter { GET_REACT(component: string, options?: ReactRouteOptions): this; }
//   }

export { react, isClientNavigation } from './reactExtension';
export { renderShell } from './shell';
export { discoverPages, generateEntrySource, buildClientBundle } from './bundler';
export { generateServerEntrySource, buildServerBundle } from './serverBundle';
export { buildAssets } from './pipeline';
export { readManifest } from './manifest';
export { NAV_HEADER } from './constants';
// Browser API for pages: import { useKustoNavigation, reload, setUrl, useLeaveGuard, publicEnv, ... } from '@expressjs-kusto/react/client'.

export type {
    ReactExtensionOptions,
    ReactRouteOptions,
    DiscoveredPage,
    KustoExtension,
    KustoRouterContext,
    KustoExtensionInitContext,
    KustoExtensionBuildContext,
    KustoLog,
    ReactNavigationOptions,
    PageRequest,
    DocumentContext,
    DocumentHook,
    ReactErrorContext,
    ClientNavigation,
    ClientNavigationRule,
    LayoutProps,
    RenderOptions,
} from './types';

export type { ShellParams } from './shell';
export type { DocumentParts, HtmlTag } from './document';
export type { ReactExtension } from './reactExtension';
export type { BuildClientOptions, BuildClientResult, PageAssets } from './bundler';
export type { BuildAssetsOptions } from './pipeline';
export type { ClientManifest } from './manifest';
export type { BootData, DeferredResult, NavPayload, NavigationSettings } from './constants';
export type { BuildServerOptions, BuildServerResult, PageStream, PageStreamOptions, RenderPage, StreamPage } from './serverBundle';
