package chinese

import (
	"embed"
	"fmt"
	"strings"
	"sync"
)

// 简繁转换，按字典组多趟执行，组内多份词表合并成一棵 Trie 后跑最长匹配。
//
//	toTraditional: [STCharacters + STPhrases] → [TWVariants]
//	toSimplified : [TWVariantsRev + TWVariantsRevPhrases] → [TSCharacters + TSPhrases]
//
// 组内必须合并：周杰伦→周杰倫、面条→麪條、乾隆（繁→简不能变成「干隆」）都依赖
// 长词优先。拆成两趟会先逐字改掉 杰→傑、发→發，词条再也匹配不上，结果是
// 周傑倫、頭發 这类半对半错。
//
// 词表由 scripts/gen-opencc-data.js 从 opencc-js 导出，不要手编：难点在于哪些词
// 不该逐字转，那正是词表里写死的特例

//go:embed data/*.tsv
var dataFS embed.FS

// 词典分组（文件名 -> 转换方向），顺序与 opencc-js 的 preset 一致
const (
	// 简 → 繁
	dictSTCharacters = "data/s2t-0-st-characters.tsv"
	dictSTPhrases    = "data/s2t-1-st-phrases.tsv"
	dictTWVariants   = "data/s2t-2-tw-variants.tsv"

	// 繁 → 简
	dictTWVariantsRev        = "data/t2s-0-tw-variants-rev.tsv"
	dictTWVariantsRevPhrases = "data/t2s-1-tw-variants-rev-phrases.tsv"
	dictTSCharacters         = "data/t2s-2-ts-characters.tsv"
	dictTSPhrases            = "data/t2s-3-ts-phrases.tsv"
)

// dictionary 是一份「最长匹配」词典
type dictionary struct {
	table  map[string]string
	maxLen int // 最长词条的字数（用于限制回退比较的长度）
}

// apply 对文本跑一遍最长匹配替换（对应 opencc-js 的 Trie.convert）。
//
// 逐字推进，在当前位置尝试尽可能长的词条，命中就整段替换，否则原样输出一个字。
// 替换后的文本不会被同一份词典再次扫描，所以不会出现 A→B、B→C 的链式错乱
func (d *dictionary) apply(text string) string {
	if text == "" || len(d.table) == 0 {
		return text
	}
	runes := []rune(text)
	var builder strings.Builder
	builder.Grow(len(text))

	for i := 0; i < len(runes); {
		limit := d.maxLen
		if remaining := len(runes) - i; remaining < limit {
			limit = remaining
		}
		matched := 0
		value := ""
		for length := limit; length >= 1; length-- {
			if candidate, ok := d.table[string(runes[i:i+length])]; ok {
				matched, value = length, candidate
				break
			}
		}
		if matched > 0 {
			builder.WriteString(value)
			i += matched
			continue
		}
		builder.WriteRune(runes[i])
		i++
	}
	return builder.String()
}

// loadGroup 把一组词表合并成一份词典。
//
// 后加载的覆盖先加载的，同键冲突时与 opencc-js 的 addWord 覆写行为一致
func loadGroup(names ...string) *dictionary {
	merged := &dictionary{table: make(map[string]string, 4096), maxLen: 1}
	for _, name := range names {
		part := loadDictionary(name)
		for key, value := range part.table {
			merged.table[key] = value
		}
		if part.maxLen > merged.maxLen {
			merged.maxLen = part.maxLen
		}
	}
	return merged
}

// loadDictionary 读取一份内置词典
func loadDictionary(name string) *dictionary {
	raw, err := dataFS.ReadFile(name)
	if err != nil {
		// embed 的文件一定存在，缺失说明构建产物不对，直接 panic
		panic(fmt.Sprintf("简繁词典缺失: %s (%v)", name, err))
	}
	return parseDictionary(string(raw))
}

// parseDictionary 把 TSV 文本解析成词典（单独抽出便于测 CRLF）
func parseDictionary(content string) *dictionary {
	table := make(map[string]string, 4096)
	maxLen := 1
	for _, line := range strings.Split(content, "\n") {
		// 去掉行尾 \r，否则转换结果里会多出一个回车
		line = strings.TrimSuffix(line, "\r")
		if line == "" {
			continue
		}
		key, value, ok := strings.Cut(line, "\t")
		if !ok || key == "" {
			continue
		}
		table[key] = value
		if length := len([]rune(key)); length > maxLen {
			maxLen = length
		}
	}
	return &dictionary{table: table, maxLen: maxLen}
}

var (
	// 词典总量约 1MB（STPhrases 占 980KB），首次用到才加载
	s2tOnce  sync.Once
	s2tChain []*dictionary

	t2sOnce  sync.Once
	t2sChain []*dictionary
)

func traditionalChain() []*dictionary {
	s2tOnce.Do(func() {
		s2tChain = []*dictionary{
			loadGroup(dictSTCharacters, dictSTPhrases),
			loadGroup(dictTWVariants),
		}
	})
	return s2tChain
}

func simplifiedChain() []*dictionary {
	t2sOnce.Do(func() {
		t2sChain = []*dictionary{
			loadGroup(dictTWVariantsRev, dictTWVariantsRevPhrases),
			loadGroup(dictTSCharacters, dictTSPhrases),
		}
	})
	return t2sChain
}

// convert 依次过每一份词典（等价于 opencc-js 的 ConverterFactory）
func convert(text string, chain []*dictionary) string {
	for _, dict := range chain {
		text = dict.apply(text)
	}
	return text
}

// ToTraditional 把简体中文转成繁体（台湾用词）
func ToTraditional(input string) string {
	if input == "" {
		return input
	}
	return convert(input, traditionalChain())
}

// ToSimplified 把繁体中文转成简体
func ToSimplified(input string) string {
	if input == "" {
		return input
	}
	return convert(input, simplifiedChain())
}

// containsChinese 判断是否含中文字符
func containsChinese(input string) bool {
	for _, char := range input {
		if char >= 0x4e00 && char <= 0x9fff {
			return true
		}
	}
	return false
}

// IsSimplifiedChinese 判断是否含简体独有字（转换后有差异即认为有简体）
func IsSimplifiedChinese(input string) bool {
	if input == "" || !containsChinese(input) {
		return false
	}
	return ToTraditional(input) != input
}

// IsTraditionalChinese 判断是否为繁体
func IsTraditionalChinese(input string) bool {
	if input == "" || !containsChinese(input) {
		return false
	}
	return ToSimplified(input) != input
}
