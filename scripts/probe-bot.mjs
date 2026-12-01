/**
 * Bot 体检：只用**非破坏性**接口读取 bot 的身份与运行状态。
 *
 * 刻意不调用 getUpdates —— 那个接口会把待处理更新取走，如果 bot 正靠长轮询跑着，
 * 我们去取一次就会把它的消息抢掉。所以这里只看：
 *   getMe                 我是谁
 *   getWebhookInfo        webhook 挂在哪、积压多少、上次报错是什么（判断"停机"的直接证据）
 *   getMyCommands         命令表（能看出它提供什么功能）
 *   getMyDescription      bot 简介
 *
 * token 从环境变量读，永不打印；Actions 会自动把 secret 值打成 ***。
 */
const API = 'https://api.telegram.org';
const SEND_TEST = process.env.SEND_TEST === '1';
const SEND_TO = process.env.SEND_TO;
const BOTS = [
  { label: 'A', token: process.env.BOT_TOKEN_A },
  { label: 'B', token: process.env.BOT_TOKEN_B },
  { label: 'pipeline(TG_BOT_TOKEN)', token: process.env.PIPELINE_BOT_TOKEN },
];

async function call(token, method, params) {
  const res = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: Boolean(data.ok), result: data.result, description: data.description };
}

const iso = (sec) => (sec ? new Date(sec * 1000).toISOString() : undefined);

for (const bot of BOTS) {
  console.log(`\n===== ${bot.label} =====`);
  if (!bot.token) {
    console.log('（没配 token，跳过）');
    continue;
  }
  try {
    const me = await call(bot.token, 'getMe');
    if (!me.ok) {
      console.log(`getMe 失败：${me.status} ${me.description ?? ''}`);
      continue;
    }
    const u = me.result;
    console.log(`[身份] @${u.username} (${u.first_name}) id=${u.id} is_bot=${u.is_bot}`);

    const wh = await call(bot.token, 'getWebhookInfo');
    const w = wh.result ?? {};
    console.log(`[webhook] url=${w.url || '(空 = 长轮询模式)'}`);
    console.log(`[积压] pending_update_count=${w.pending_update_count ?? 0}`);
    if (w.last_error_message) {
      console.log(`[上次报错] ${iso(w.last_error_date)} ${w.last_error_message.slice(0, 160)}`);
    }
    if (w.ip_address) console.log(`[出口IP] ${w.ip_address}`);

    const cmds = await call(bot.token, 'getMyCommands');
    if (cmds.ok && cmds.result?.length) {
      console.log('[命令] ' + cmds.result.map((c) => `/${c.command} ${c.description}`).join(' | '));
    } else {
      console.log('[命令] （未设置）');
    }

    const desc = await call(bot.token, 'getMyDescription');
    if (desc.ok && desc.result?.description) console.log(`[简介] ${desc.result.description.replace(/\s+/g, ' ').slice(0, 300)}`);
    const short = await call(bot.token, 'getMyShortDescription');
    if (short.ok && short.result?.short_description) {
      console.log(`[短简介] ${short.result.short_description.replace(/\s+/g, ' ').slice(0, 160)}`);
    }

    // 只发一条测试消息（不读更新），用来确认 token 有效 + 这个 bot 能不能私聊到你
    if (SEND_TEST && SEND_TO) {
      const sent = await call(bot.token, 'sendMessage', {
        chat_id: SEND_TO,
        text: `🔔 体检：我是 ${u.first_name}（@${u.username}），推送通道已通。`,
        disable_notification: true,
        link_preview_options: { is_disabled: true },
      });
      console.log(
        sent.ok
          ? `[测试发送] ok message_id=${sent.result?.message_id}`
          : `[测试发送] 失败 ${sent.status} ${sent.description ?? ''}`,
      );
    }
  } catch (err) {
    console.log(`请求异常：${err.message.slice(0, 160)}`);
  }
}