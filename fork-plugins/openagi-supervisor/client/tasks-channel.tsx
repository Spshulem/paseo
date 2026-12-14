import { useState } from "react";
import { Text, View } from "react-native";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { taskComplete, taskCreate, tasksList } from "../shared/contracts";
import { Button, Failure, type Styles } from "./ui";

export function TasksChannel({
  hostId,
  theme,
  styles,
}: {
  hostId: string;
  theme: PluginScreenProps["theme"];
  styles: Styles;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchTasks = useRpc(tasksList);
  const runCreate = useRpc(taskCreate);
  const runComplete = useRpc(taskComplete);

  const [newTitle, setNewTitle] = useState("");
  const [completingId, setCompletingId] = useState<string | null>(null);

  const tasksQuery = useQuery({
    queryKey: ["openagi", hostId, "tasks"],
    queryFn: () => fetchTasks({ queue: "user" }),
    refetchInterval: 20_000,
    retry: false,
  });

  const createMut = useMutation({
    mutationFn: (title: string) => runCreate({ title }),
    onSuccess: () => {
      setNewTitle("");
      void queryClient.invalidateQueries({ queryKey: ["openagi", hostId, "tasks"] });
      toast.show("Task added.", { variant: "success" });
    },
    onError: (err) => toast.error(err.message || "Could not create task."),
  });

  const completeMut = useMutation({
    mutationFn: (id: string) => runComplete({ id }),
    onMutate: (id) => setCompletingId(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["openagi", hostId, "tasks"] });
      toast.show("Marked done.", { variant: "success" });
    },
    onError: (err) => toast.error(err.message || "Could not complete task."),
    onSettled: () => setCompletingId(null),
  });

  const allTasks = tasksQuery.data?.tasks ?? [];
  const openTasks = allTasks.filter((t) => t.status !== "done" && t.status !== "completed");

  return (
    <View style={{ gap: 10 }}>
      <View style={styles.deckCard}>
        <View style={styles.between}>
          <Text style={styles.headline}>✅ Tasks & Today Queue</Text>
          <Text style={styles.caption}>
            {openTasks.length} open · ask Supervisor below to prioritize or break down
          </Text>
        </View>

        <View style={styles.row}>
          <TextInput
            accessibilityLabel="Add OpenAGI task"
            placeholder="Quick add task…"
            placeholderTextColor={theme.colors.foregroundMuted}
            value={newTitle}
            onChangeText={setNewTitle}
            onSubmitEditing={() => {
              if (newTitle.trim() && !createMut.isPending) createMut.mutate(newTitle.trim());
            }}
            style={[styles.compactInput, { flex: 1 }]}
          />
          <Button
            label={createMut.isPending ? "Adding…" : "Add Task"}
            variant="primary"
            disabled={createMut.isPending || !newTitle.trim()}
            onPress={() => createMut.mutate(newTitle.trim())}
            styles={styles}
          />
        </View>
      </View>

      {tasksQuery.isError && (
        <Failure
          message={tasksQuery.error?.message || "Could not load OpenAGI tasks."}
          retry={() => void tasksQuery.refetch()}
          styles={styles}
        />
      )}

      {tasksQuery.isPending ? (
        <Text style={styles.muted}>Loading tasks…</Text>
      ) : openTasks.length === 0 ? (
        <View style={styles.card}>
          <Text style={styles.headline}>No open tasks</Text>
          <Text style={styles.muted}>
            Add one above or ask Supervisor in #general to create or schedule tasks.
          </Text>
        </View>
      ) : (
        openTasks.map((task) => {
          const busy = completingId === task.id && completeMut.isPending;
          return (
            <View key={task.id} style={styles.card}>
              <View style={styles.between}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={styles.decisionText}>{task.title}</Text>
                  {Boolean(task.notes || task.dueAt) && (
                    <Text numberOfLines={2} style={styles.caption}>
                      {[task.dueAt ? `Due ${task.dueAt.slice(0, 10)}` : null, task.notes]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  )}
                </View>
                <Button
                  label={busy ? "Saving…" : "✓ Done"}
                  variant="secondary"
                  disabled={busy}
                  onPress={() => completeMut.mutate(task.id)}
                  styles={styles}
                />
              </View>
            </View>
          );
        })
      )}
    </View>
  );
}
