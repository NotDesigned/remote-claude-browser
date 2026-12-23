/** 「通行密钥」 of a configuration's card: what sites saved in it, and deleting one. */
import type { SavedPasskey } from "@mirror/protocol";
import { deletePasskey, listPasskeys } from "../accounts";
import { useAsyncAction } from "../async-action";
import type { ConfirmRequest } from "../panel";
import { usePolling } from "../polling";
import { LoadError, Loading, Row } from "../ui";

export function SavedPasskeyList({
  profileId,
  confirm,
}: {
  profileId: string;
  confirm(request: ConfirmRequest): Promise<boolean>;
}) {
  const polled = usePolling(() => listPasskeys(profileId), 5000);
  const { busy, error, run } = useAsyncAction();
  const remove = async ({ id, site, name }: SavedPasskey) => {
    if (
      !(await confirm({
        title: `删除 ${site} 的通行密钥？`,
        message: `「${name}」不能再用它登录，此操作不能恢复。网站的账号设置里还会列着它，要在那里另外删除。`,
        confirmLabel: "删除",
        danger: true,
      }))
    )
      return;
    await run(() => deletePasskey(profileId, id));
    await polled.refresh();
  };
  const passkeys = polled.data?.passkeys;
  return (
    <>
      {polled.error && <LoadError error={polled.error} onRetry={() => void polled.refresh()} />}
      {error && (
        <p class="message" data-tone="bad" role="alert">
          {error}
        </p>
      )}
      {passkeys === undefined ? (
        !polled.error && <Loading>正在读取…</Loading>
      ) : passkeys.length === 0 ? (
        <p class="empty">还没有通行密钥。网站要创建时，可以保存到这个配置。</p>
      ) : (
        <>
          <p class="hint">能打开这个配置，就能用这些通行密钥登录。</p>
          <ul class="list">
            {passkeys.map((passkey) => (
              <Row
                key={passkey.id}
                title={passkey.site}
                actions={
                  <button
                    type="button"
                    class="btn quiet danger"
                    aria-label={`删除 ${passkey.site} 的「${passkey.name}」`}
                    disabled={busy}
                    onClick={() => void remove(passkey)}
                  >
                    删除
                  </button>
                }
              >
                <span class="hint">
                  {passkey.name} · {new Date(passkey.createdAt).toLocaleDateString()}
                </span>
              </Row>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
