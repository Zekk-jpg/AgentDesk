/// <reference types="vite/client" />
import type { AgentDeskApi } from '../../shared/api';

declare global {
  interface Window {
    agentDesk: AgentDeskApi;
  }
}
