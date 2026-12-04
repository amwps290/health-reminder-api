import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { api } from "../api";
import { ErrorNotice } from "./StateViews";

export function LogoutButton({ className }: { className: string }) {
  const queryClient = useQueryClient();
  const logout = useMutation({
    mutationFn: () => api<{ authenticated: boolean }>("/auth/logout", { method: "POST" }),
    onSuccess: async () => {
      await queryClient.cancelQueries();
      queryClient.setQueryData(["session"], { authenticated: false });
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== "session" });
    },
  });
  return (
    <div className={className}>
      <button type="button" className="secondary-button" onClick={() => logout.mutate()} disabled={logout.isPending}>
        <LogOut size={18} aria-hidden="true" />{logout.isPending ? "正在退出" : "退出登录"}
      </button>
      {logout.isError && <ErrorNotice message={logout.error.message} />}
    </div>
  );
}
