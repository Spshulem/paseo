import { useState, useEffect } from "react";
import { View, Text, Pressable, Switch } from "react-native";
import { TextInput, FlatList } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { searchRpc } from "../shared/search";

export function ConversationSearch({ theme, host, navigation, params }: PluginScreenProps) {
  const [query, setQuery] = useState(params.query ?? "");
  const [debounced, setDebounced] = useState(query);
  const [includeArchived, setIncludeArchived] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(timer);
  }, [query]);
  const search = useRpc(searchRpc);
  const result = useQuery({
    queryKey: ["conversation-search", host.id, debounced, includeArchived],
    queryFn: () => search({ query: debounced, includeArchived }),
    refetchInterval: (state) => (state.state.data?.indexing ? 1000 : 30_000),
  });
  const data = result.data;
  const failure = result.error?.message ?? data?.error;
  return (
    <View style={{ flex: 1, padding: 16, gap: 12, backgroundColor: theme.colors.surface0 }}>
      <TextInput
        testID="conversation-search-input"
        value={query}
        onChangeText={setQuery}
        placeholder="Search titles and recent messages…"
        placeholderTextColor={theme.colors.foregroundMuted}
        maxLength={300}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="Search conversation text"
        style={{
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface1,
          padding: 12,
          minHeight: 44,
          borderRadius: 12,
          fontSize: 16,
        }}
      />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Switch
          value={includeArchived}
          onValueChange={setIncludeArchived}
          accessibilityLabel="Include archived chats in search"
        />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          Include archived chats
        </Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
        Searches up to 60 recent messages per chat. All words must match.
      </Text>
      {failure ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.foreground }}>
          Search failed: {failure}
        </Text>
      ) : (
        <Text
          testID="conversation-search-coverage"
          style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}
        >
          {data
            ? `${data.indexing ? "Indexing" : "Indexed"} ${data.indexed} of ${data.total} conversations${data.unavailable ? ` · ${data.unavailable} available by title only` : ""}`
            : "Loading conversations…"}
        </Text>
      )}
      <FlatList
        data={data?.results ?? []}
        keyExtractor={(item) => item.agentId}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          <Text style={{ color: theme.colors.foregroundMuted, paddingVertical: 12 }}>
            {debounced
              ? data?.indexing
                ? "Searching saved conversations…"
                : "No matching conversations."
              : "Try a customer name, feature, error message, or phrase you remember."}
          </Text>
        }
        renderItem={({ item }) => (
          <Pressable
            testID={`conversation-search-result-${item.agentId}`}
            accessibilityRole="button"
            accessibilityLabel={`Open ${item.title}`}
            onPress={() => navigation?.openAgent({ agentId: item.agentId })}
            style={({ pressed }) => ({
              paddingVertical: 14,
              paddingHorizontal: 10,
              gap: 6,
              borderBottomWidth: 1,
              borderColor: theme.colors.surface2,
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
            })}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "500" }}>
              {item.title}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {item.provider}
              {item.archived ? " · Archived" : ""}
            </Text>
            <Text style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}>
              {item.snippet}
            </Text>
          </Pressable>
        )}
      />
    </View>
  );
}
