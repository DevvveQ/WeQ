// @ts-nocheck
import { memo } from 'react';
import { ContactList, ConversationList, GroupList } from './sidebar';
import { ToolsPane } from './toolsPane';
import type { ToolPaneGroup, ToolPaneItem } from './toolRegistry';
import type {
  Contact,
  ContactSection,
  ContactTab,
  Conversation,
  ConversationDrafts,
  ConversationPreference,
  MainView,
  User,
} from './types';

/**
 * Sidebar content per view.
 *
 * The search box no longer filters these lists — typing in it only drives the
 * unified search dropdown (see SearchDropdown in MainView). The tools pane is
 * the one exception: it keeps its own local keyword filter.
 */
export const ChatSidebarContent = memo(function ChatSidebarContent({
  active = true,
  user,
  view,
  contactTab,
  onContactTabChange,
  conversations,
  categoryDefinitions = [],
  specialContactSections = [],
  historicalContactSections = [],
  activeConversationId,
  selectedGroupConversationId,
  selectedContactId,
  conversationPrefs,
  drafts,
  contacts,
  contactsError,
  contactsUsingFallback,
  onRetryContacts,
  query,
  loading,
  onLoadMoreConversations,
  conversationsHasMore,
  conversationsLoadingMore,
  onSelectConversation,
  onSelectContact,
  onSelectGroup,
  toolRegistry,
  activateToolsOnSelect,
  onSelectTool,
}: {
  active?: boolean;
  user?: User;
  view: MainView;
  contactTab: ContactTab;
  onContactTabChange?: (tab: ContactTab) => void;
  conversations: Conversation[];
  categoryDefinitions?: { id: number; name: string; buddyCount: number; sortOrder?: number }[];
  specialContactSections?: ContactSection[];
  historicalContactSections?: ContactSection[];
  activeConversationId: string | null;
  selectedGroupConversationId: string | null;
  selectedContactId: string | null;
  conversationPrefs: Record<string, ConversationPreference>;
  drafts: ConversationDrafts;
  contacts: Contact[];
  contactsError?: string | null;
  contactsUsingFallback?: boolean;
  onRetryContacts?: () => void;
  query: string;
  loading?: boolean;
  onLoadMoreConversations?: () => void;
  conversationsHasMore?: boolean;
  conversationsLoadingMore?: boolean;
  onSelectConversation: (conversationId: string, event?: React.MouseEvent) => void;
  onSelectContact: (contact: Contact) => void;
  onSelectGroup: (conversationId: string, event?: React.MouseEvent) => void;
  toolRegistry?: ToolPaneGroup[];
  activateToolsOnSelect?: boolean;
  onSelectTool?: (item: ToolPaneItem) => void;
}) {
  if (view === 'messages') {
    return (
      <ConversationList
        active={active}
        conversations={conversations}
        activeConversationId={activeConversationId}
        preferences={conversationPrefs}
        drafts={drafts}
        user={user}
        loading={loading}
        onLoadMore={onLoadMoreConversations}
        hasMore={conversationsHasMore}
        loadingMore={conversationsLoadingMore}
        onSelect={onSelectConversation}
      />
    );
  }

  if (view === 'tools') {
    return (
      <ToolsPane
        query={query}
        registry={toolRegistry}
        activateOnSelect={activateToolsOnSelect}
        onSelectItem={onSelectTool}
      />
    );
  }

  if (view === 'contacts') {
    if (contactTab === 'friends') {
      return (
        <ContactList
          active={active}
          contactTab={contactTab}
          onContactTabChange={onContactTabChange}
          contacts={contacts}
          contactsError={contactsError}
          contactsUsingFallback={contactsUsingFallback}
          onRetryContacts={onRetryContacts}
          categoryDefinitions={categoryDefinitions}
          specialSections={specialContactSections}
          trailingSections={historicalContactSections}
          activeContactId={selectedContactId}
          loading={loading}
          onSelect={onSelectContact}
        />
      );
    }

    return (
      <GroupList
        active={active}
        contactTab={contactTab}
        onContactTabChange={onContactTabChange}
        conversations={conversations}
        activeConversationId={selectedGroupConversationId}
        loading={loading}
        onSelect={onSelectGroup}
      />
    );
  }

  return null;
});
