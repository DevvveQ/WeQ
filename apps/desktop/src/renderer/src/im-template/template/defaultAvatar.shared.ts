type AvatarPalette = {
  bgTop: string;
  bgBottom: string;
  body: string;
  bodyBottom: string;
  face: string;
  eye: string;
  cheek: string;
  shadow: string;
};

export const PALETTES: AvatarPalette[] = [
  {
    // 晴空蓝
    bgTop: '#45c4ff',
    bgBottom: '#137df5',
    body: '#ffffff',
    bodyBottom: '#e7f3ff',
    face: '#ffffff',
    eye: '#173866',
    cheek: '#ff8da1',
    shadow: '#0848a8',
  },
  {
    // 青柠薄荷
    bgTop: '#3ee0a4',
    bgBottom: '#0ea375',
    body: '#ffffff',
    bodyBottom: '#e6faf2',
    face: '#ffffff',
    eye: '#124537',
    cheek: '#ff9687',
    shadow: '#075c42',
  },
  {
    // 暖阳蜜桃
    bgTop: '#ffc457',
    bgBottom: '#f27824',
    body: '#ffffff',
    bodyBottom: '#fff2e2',
    face: '#ffffff',
    eye: '#542a0e',
    cheek: '#ff7575',
    shadow: '#a34408',
  },
  {
    // 樱花粉莓
    bgTop: '#ff90b3',
    bgBottom: '#e6427d',
    body: '#ffffff',
    bodyBottom: '#ffeaf2',
    face: '#ffffff',
    eye: '#541835',
    cheek: '#ff6691',
    shadow: '#99184a',
  },
  {
    // 星云淡紫
    bgTop: '#a48eff',
    bgBottom: '#5f49e6',
    body: '#ffffff',
    bodyBottom: '#efeaff',
    face: '#ffffff',
    eye: '#271c5c',
    cheek: '#ff8ab5',
    shadow: '#322099',
  },
  {
    // 海盐青碧
    bgTop: '#36dede',
    bgBottom: '#0c8fa8',
    body: '#ffffff',
    bodyBottom: '#e6f9fa',
    face: '#ffffff',
    eye: '#103e4a',
    cheek: '#ff9682',
    shadow: '#075266',
  },
];

export function pickDefaultAvatarIndex(seed: string) {
  let hash = 0;

  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }

  return hash % PALETTES.length;
}
