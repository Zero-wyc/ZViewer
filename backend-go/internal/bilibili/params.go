package bilibili

import "strings"

const upperhex = "0123456789ABCDEF"

// encodeComponent 与 JS 的 encodeURIComponent 逐字节一致
//
// 不能用 url.QueryEscape：它把空格编成 '+'，还会转义 ! ( ) * 和单引号。
// w_rid 是对排序后的 query 串加 mixinKey 做 MD5，编码差一个字节签名即失效，
// 接口返回 -403/-352
func encodeComponent(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 8)
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9':
			b.WriteByte(c)
		case c == '-', c == '_', c == '.', c == '!', c == '~', c == '*', c == '\'', c == '(', c == ')':
			b.WriteByte(c)
		default:
			b.WriteByte('%')
			b.WriteByte(upperhex[c>>4])
			b.WriteByte(upperhex[c&0x0f])
		}
	}
	return b.String()
}

// Params 是保持插入顺序的查询参数容器
type Params struct {
	keys []string
	vals map[string]string
}

// NewParams 构造空参数集
func NewParams() *Params {
	return &Params{vals: make(map[string]string, 8)}
}

// Set 写入参数，已存在的键保留原插入位置
func (p *Params) Set(key, value string) *Params {
	if _, ok := p.vals[key]; !ok {
		p.keys = append(p.keys, key)
	}
	p.vals[key] = value
	return p
}

// Get 读取参数值
func (p *Params) Get(key string) string { return p.vals[key] }

// Clone 深拷贝，签名时追加 wts/w_rid 不影响调用方
func (p *Params) Clone() *Params {
	out := NewParams()
	for _, k := range p.keys {
		out.Set(k, p.vals[k])
	}
	return out
}

// Encode 按插入顺序拼成 query 串，不带前导 ?
func (p *Params) Encode() string {
	var b strings.Builder
	for i, k := range p.keys {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(encodeComponent(k))
		b.WriteByte('=')
		b.WriteString(encodeComponent(p.vals[k]))
	}
	return b.String()
}
