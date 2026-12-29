import { createRoot } from 'react-dom/client';
import {
  ContactRow,
  ContactSection,
} from '../../src/renderer/src/components/contactProfile/ContactRow';
import '../../src/renderer/src/styles/index.css';
import '../../src/renderer/src/styles/contact-card.css';
import '../../src/renderer/src/styles/contact-workspace.css';
import '../../src/renderer/src/styles/friend-clue.css';

const text = '第一行文字\n第二行文字\n第三行文字';
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const privileges = Array.from({ length: 28 }, (_, index) => `privilege-${index}`);

const sections = ['weq-contact-card', 'weq-contact-profile-v2', 'weq-group-page'].flatMap(
  (surface) =>
    [false, true].flatMap((preceding) =>
      [false, true].map((descriptionOnly) => (
        <main
          key={`${surface}-${preceding}-${descriptionOnly}`}
          className={surface}
          data-section-fixture
          data-preceding={preceding}
          style={{ width: 'min(440px, calc(100vw - 32px))', margin: '16px auto', padding: 16 }}
        >
          <div className="weq-contact-sections">
            <ContactSection title="个人资料" fields>
              <div className="weq-profile-row-slot">
                <ContactRow label="昵称" value={preceding ? '合成机器人' : null} />
              </div>
            </ContactSection>
            <ContactSection title="QQ 账号" fields>
              <div className="weq-profile-row-slot">
                <ContactRow label="已开通特权" value={null} />
              </div>
            </ContactSection>
            <ContactSection title="机器人信息" fields anchor="bot">
              <div className="weq-profile-row-slot">
                {descriptionOnly ? (
                  <p className="weq-contact-description">合成机器人简介</p>
                ) : (
                  <ContactRow label="唤醒指令" value="/help" />
                )}
              </div>
            </ContactSection>
          </div>
        </main>
      )),
    ),
);

createRoot(document.getElementById('root')!).render(
  new URLSearchParams(location.search).has('sections') ? (
    sections
  ) : (
    <main
      className="weq-contact-card weq-contact-profile-v2"
      style={{
        width: 'min(440px, calc(100vw - 32px))',
        margin: '16px auto',
        padding: 16,
        maxHeight: 'none',
      }}
    >
      <ContactRow label="普通文字" value={text} />
      <ContactRow label="复制文字" value={text} copyValue={text} />
      <ContactRow label="编辑文字" value={text} onActivate={() => {}} />
      <ContactRow label="最后群发言" value="2026-12-29 19:11" />
      <ContactRow label="全局群等级" value="Lv.6" />
      <ContactRow label="全局群积分" value="411" />
      <ContactRow label="公司详细地址" value="北京市海淀区中关村大街 1 号" />
      <ContactRow label="我的入群时间" icon={<img src={image} alt="" />} value="2026-01-01" />
      <ContactRow label="在本群添加的好友数" value="3 人" />
      <ContactRow
        label="用于测试超长动态标签安全折行的外部字段标题"
        value="超长标签应封顶换行而不挤爆值列"
        valueClassName="weq-test-oversized-label"
      />
      <ContactRow label="互动标识">
        <div className="weq-profile-tags">
          {['友谊的小船', '友谊的巨轮', '聊天之火', '幸运字符', '亲密互动'].map((name) => (
            <button type="button" className="weq-contact-value" key={name}>
              <img src={image} alt="" width={18} height={18} />
              {name}
            </button>
          ))}
        </div>
      </ContactRow>
      <ContactRow label="来源群">
        <button type="button" className="weq-friend-source-group">
          <img src={image} alt="" />
          <span>{text}</span>
        </button>
      </ContactRow>
      <ContactRow label="QQ 秀">
        <div className="weq-contact-qqshow">
          <img src={image} alt="合成图片" />
        </div>
      </ContactRow>
      <ContactRow label="已开通特权">
        <div className="weq-profile-privileges">
          {privileges.map((id) => (
            <img key={id} className="weq-profile-privilege" src={image} alt="" />
          ))}
        </div>
      </ContactRow>
    </main>
  ),
);
