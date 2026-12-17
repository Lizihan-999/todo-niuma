import { Router, type Request, type Response } from 'express';

/**
 * 隐私政策页面路由。
 * 微信小程序审核要求提供可访问的隐私政策 URL。
 */
export function createPrivacyRouter(): Router {
	const router = Router();

	router.get('/', (_req: Request, res: Response) => {
		res.setHeader('Content-Type', 'text/html; charset=utf-8');
		res.send(PRIVACY_HTML);
	});

	return router;
}

const PRIVACY_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>隐私政策 - 智能待办</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;line-height:1.8;color:#333;background:#f8f9fa;padding:20px}
.container{max-width:720px;margin:0 auto;background:#fff;border-radius:8px;padding:32px 24px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:22px;margin-bottom:8px;color:#1a1a1a}
.updated{font-size:13px;color:#999;margin-bottom:24px}
h2{font-size:16px;color:#1a1a1a;margin:20px 0 8px;padding-bottom:6px;border-bottom:1px solid #eee}
p,li{font-size:14px;color:#555}
ul{padding-left:20px;margin:6px 0}
li{margin:4px 0}
.footer{margin-top:28px;padding-top:16px;border-top:1px solid #eee;font-size:13px;color:#999}
</style>
</head>
<body>
<div class="container">
<h1>隐私政策</h1>
<p class="updated">最后更新：2026 年 12 月</p>

<h2>一、我们收集的信息</h2>
<ul>
<li><strong>账号信息</strong>：用户名/工号（注册登录）、微信 OpenID（微信授权登录）</li>
<li><strong>任务与执行日志</strong>：您创建的待办事项、标签、打卡记录与未完成原因记录</li>
<li><strong>聊天与记忆数据</strong>：您与 AI 助手的对话内容、目标规划记录及主动保存的长期记忆</li>
<li><strong>AI API 密钥</strong>：您自行配置的第三方模型 API Key（AES-256-GCM 加密存储，仅用于代理调用）</li>
<li><strong>知识库与多媒体内容</strong>：您主动上传的文本、文档（PDF/DOCX/TXT/MD）、语音（仅用于实时转写为文本，不持久保存原始音频）与图片（仅用于识图拆解待办，不持久保存原始图片）</li>
</ul>

<h2>二、信息的使用目的</h2>
<ul>
<li>提供待办事项管理、每日打卡与执行统计服务</li>
<li>AI 辅助任务拆解、目标规划、今日重点聚焦与每周复盘</li>
<li>智能对话与长期记忆辅助</li>
<li>知识库检索与个人数据备份导出</li>
</ul>

<h2>三、第三方服务共享与内容安全</h2>
<p>为实现 AI 推理与合规审核功能，您的部分数据会与以下第三方服务交互：</p>
<ul>
<li><strong>阿里云百炼（DashScope）</strong>：AI 模型推理、语音转写与向量化服务。传输内容仅包含当前请求所需上下文，不用于模型训练。</li>
<li><strong>微信内容安全服务</strong>：微信小程序用户提交的文本与反馈会接入微信内容安全校验以保障社区合规。</li>
</ul>
<p>除上述必要场景外，我们不会向任何第三方出售、出租或共享您的个人信息。</p>

<h2>四、AI 生成合成内容标识</h2>
<p>依据《人工智能生成合成内容标识办法》，本应用内所有由大模型生成的任务拆解草稿、目标规划、对话回复、每日聚焦建议与每周复盘均显式标注「AI 生成内容」提示，供您核实后使用。</p>

<h2>五、数据安全</h2>
<ul>
<li>所有数据传输采用 HTTPS 加密</li>
<li>密码使用 bcrypt 单向哈希存储</li>
<li>AI API 密钥使用服务端主密钥加密存储，仅服务端推理时临时解密</li>
<li>数据库访问严格限制，仅授权服务可连接</li>
</ul>

<h2>六、您的权利</h2>
<ul>
<li><strong>数据访问与导出</strong>：您可在「设置中心 / 我的 → 导出个人数据」一键下载全量个人数据（JSON 格式）</li>
<li><strong>账号注销与删除</strong>：您可在「设置中心 / 我的 → 注销账号」永久删除您的账号及全部任务、知识库、记忆、对话与计划记录（平台匿名统计的共享模型用量除外，且不包含任何身份标识）</li>
<li><strong>撤回微信授权</strong>：已设置密码的账号可在「设置中心 / 我的 → 解除微信绑定」撤回微信授权</li>
</ul>

<h2>七、未成年人保护</h2>
<p>本服务面向成年用户。若您为未满 14 周岁的未成年人，请在监护人指导下使用本服务。</p>

<h2>八、政策更新</h2>
<p>我们可能会适时更新本隐私政策。重大变更将通过应用内通知方式告知您。</p>

<h2>九、联系与反馈</h2>
<p>如您对本隐私政策或 AI 服务有任何疑问、建议或内容申诉，请通过应用内「设置中心 / 我的 → 意见反馈」提交，我们将及时处理。</p>

<div class="footer">
<p>© 2026 智能待办 团队</p>
</div>
</div>
</body>
</html>`;
