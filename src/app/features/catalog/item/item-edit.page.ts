import { Component, HostListener, computed, inject, signal } from '@angular/core';
import { FormBuilder, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { forkJoin, of, Observable, map, filter, take, catchError } from 'rxjs';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';

import { Select } from '../../../shared/ui/select/select';
import { ImageUploadService } from '../../../core/api/image-upload.service';
import { TooltipService } from '../../../shared/ui/tooltip.service';
import { ToastService } from '../../../shared/ui/toast/toast.service';
import { ConfirmService } from '../../../shared/ui/confirm/confirm.service';
import { ItemContent } from './item-content';
import { WysiwygEditor } from '../../../shared/ui/wysiwyg-editor/wysiwyg-editor';
import { Modal } from '../../../shared/ui/modal/modal';
import { VariantEditModal } from './variant-edit';
import { RepoPick, RepoQuickSync } from './repo-quick-sync';

/**
 * Image sub-type for item photos linked with ProductManagement/AddImage. The server derives
 * Image.ImageTypeId from ImageType (ExternalEntityType, ExternalEntitySubType); the .NET admin
 * uses ('Item', 'Original'). An unknown pair saves ImageTypeId = 0, which drops the photo from
 * every query that inner-joins ImageType (storefront item images, image library).
 */
const ITEM_IMAGE_SUBTYPE = 'Original';
import { ItemService } from './item.service';
import {
  ItemDetail,
  ItemPricing,
  ItemVariantOptionSel,
  ItemVariantRow,
  NamedOption,
  SubCategoryOption,
  TaxOption,
  ItemPriceRange,
  ItemCustomField,
  StockTransaction,
  CustomFieldOption,
  ItemImage,
  RepoTaxChange,
} from './item.models';

/** Local row for the Variants tab: an option with per-value selection. */
interface OptionRow {
  variantOptionId: number;
  optionName: string;
  isApplicable: boolean;
  isFilterable: boolean;
  /** Item-level attribute (option NOT applied on variant) → values are single-select; otherwise multi-select. */
  singleSelect: boolean;
  values: {
    optionValueId: number; // category value id
    optionValueName: string;
    selected: boolean;
    savedValueId: number; // item's existing variantOptionValueId (0 if new)
  }[];
}

@Component({
  selector: 'app-item-edit-page',
  imports: [ReactiveFormsModule, FormsModule, RouterLink, DecimalPipe, NgTemplateOutlet, Select, ItemContent, VariantEditModal, RepoQuickSync, WysiwygEditor, Modal],
  templateUrl: './item-edit.page.html',
})
export class ItemEditPage {
  /** Saved-state snapshot used to detect unsaved work across every step. */
  private baseline = '';
  private optionsBaseline = '';
  /** Background loads still running after opening an item; the saved snapshot is taken when they finish. */
  private initPending = 0;
  private initDone(): void {
    if (this.initPending > 0 && --this.initPending === 0) this.markClean();
  }

  private readonly fb = inject(FormBuilder);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly service = inject(ItemService);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);
  private readonly uploader = inject(ImageUploadService);
  public readonly tooltip = inject(TooltipService);

  readonly itemId = signal(0);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly uploading = signal(false);
  readonly uploadProgress = signal(0);
  readonly localPreviews = signal<{ id: string; file: File; dataUrl: string; progress?: number; uploading?: boolean }[]>([]);

  readonly brands = signal<NamedOption[]>([]);
  readonly categories = signal<NamedOption[]>([]);
  readonly allSubCategories = signal<SubCategoryOption[]>([]);
  readonly subCategories = computed(() => this.allSubCategories().filter((s) => !s.parentSubCategoryId));
  readonly families = computed(() => {
    const parentId = this.selectedSubCategoryId();
    return this.allSubCategories().filter((s) => s.parentSubCategoryId === parentId);
  });
  readonly selectedSubCategoryId = signal<number>(0);
  readonly selectedFamilyId = signal<number>(0);
  readonly taxes = signal<TaxOption[]>([]);
  readonly itemCodeFormat = signal('');
  readonly itemCodeFormatId = signal(0);
  readonly itemCount = signal(0);
  readonly currency = signal('');

  readonly pricing = signal<ItemPricing[]>([]);
  readonly media = signal<ItemImage[]>([]);
  newImagesToLink: string[] = [];

  // Tiered Pricing (Price Range)
  readonly isPriceRange = signal(false);
  readonly priceRanges = signal<ItemPriceRange[]>([]);

  // Custom Fields
  readonly customFields = signal<ItemCustomField[]>([]);

  // Stock History
  readonly stockTransactions = signal<StockTransaction[]>([]);

  // Variant options (per-value selection merged from category options + item's saved selection)
  readonly optionRows = signal<OptionRow[]>([]);
  readonly loadingOptions = signal(false);
  /** True once the current category's options loaded successfully (a failed load must not read as "no options"). */
  readonly optionsLoaded = signal(false);
  /** Options applied on variants (multi-select) vs item-level attributes (single-select). */
  readonly variantLevelOptions = computed(() => this.optionRows().filter((r) => !r.singleSelect));
  readonly itemLevelOptions = computed(() => this.optionRows().filter((r) => r.singleSelect));
  private itemSavedOptions: ItemVariantOptionSel[] = [];

  // Generated variants of the item
  readonly variants = signal<ItemVariantRow[]>([]);
  readonly allVariants = signal<ItemVariantRow[]>([]);
  readonly loadingVariants = signal(false);
  // Variant add/edit modal
  readonly variantModalOpen = signal(false);
  readonly editingVariantId = signal(0);

  // "Sync with Repository": the single entry point for creating a variant from an ERP record.
  readonly repoSyncOpen = signal(false);
  /** Record picked in the options flow, handed to the variant editor as a prefill. */
  readonly repoPrefill = signal<RepoPick | null>(null);
  /** The category has options that generate variants (Size, Colour…). */
  readonly hasVariantOptions = computed(() => this.variantLevelOptions().length > 0);
  /**
   * Offered on a saved item once its category options have loaded. With variant options every
   * ERP record becomes another variant, so it always shows. Without them the item has a single
   * variant, so it shows only until that variant exists (linking an existing variant isn't built).
   */
  readonly canSyncRepo = computed(
    () =>
      this.itemId() > 0 &&
      this.optionsLoaded() &&
      !this.loadingOptions() &&
      !this.loadingVariants() &&
      (this.hasVariantOptions() || this.allVariants().length === 0),
  );

  // Variant filtering
  readonly variantFilters = signal<Record<number, number>>({});

  // Variant image mapping
  readonly showImageMapModal = signal(false);
  readonly selectedVariantForImage = signal<ItemVariantRow | null>(null);
  readonly variantImageSelection = signal<number[]>([]);
  readonly savingImageMapping = signal(false);

  // ── Guided wizard ────────────────────────────────────────────────
  readonly step = signal(1);
  readonly steps: { n: number; label: string; hint: string; requiresSave?: boolean }[] = [
    { n: 1, label: 'Details', hint: 'Name, brand & category' },
    { n: 2, label: 'Pricing', hint: 'MRP, discount & cost' },
    { n: 3, label: 'Media', hint: 'Product photos' },
    { n: 4, label: 'Variants', hint: 'Options & combinations' },
    { n: 5, label: 'Content', hint: 'Tags, SEO & FAQs', requiresSave: true },
    { n: 6, label: 'Stock', hint: 'Batches & warehouses', requiresSave: true },
  ];
  readonly lastStep = 6;

  /** Step 1 required fields — must be valid before advancing. */
  detailsValid(): boolean {
    const c = this.form.controls;
    return c.itemName.valid && Number(c.brandId.value) > 0 && Number(c.categoryId.value) > 0;
  }

  /**
   * When the last input of the current step is filled, scroll down to the
   * wizard footer and focus Continue so the user can proceed without hunting for it.
   */
  onFieldChange(ev: Event): void {
    if (this.step() >= this.lastStep) return;
    const target = ev.target as HTMLElement | null;
    const footer = document.getElementById('wizard-footer');
    if (!target || !footer || !footer.parentElement) return;
    const skip = '#wizard-footer, app-modal';
    if (target.closest(skip)) return;
    const fields = Array.from(
      footer.parentElement.querySelectorAll<HTMLElement>(
        'input:not([type=hidden]):not([disabled]), textarea:not([disabled]), select:not([disabled])',
      ),
    ).filter((e) => !e.closest(skip) && e.getClientRects().length > 0);
    if (fields[fields.length - 1] !== target) return;
    footer.scrollIntoView({ behavior: 'smooth', block: 'end' });
    document.getElementById('wizard-continue')?.focus({ preventScroll: true });
  }

  goToStep(n: number): void {
    if (n === this.step()) return;
    // Advancing beyond Details requires the core fields.
    if (n > 1 && !this.detailsValid()) {
      this.form.controls.itemName.markAsTouched();
      this.toast.error('Fill in item name, brand and category first.');
      this.step.set(1);
      return;
    }
    this.step.set(n);
    this.scrollTop();
  }

  nextStep(): void {
    if (this.step() < this.lastStep) this.goToStep(this.step() + 1);
  }

  prevStep(): void {
    if (this.step() > 1) {
      this.step.set(this.step() - 1);
      this.scrollTop();
    }
  }

  private scrollTop(): void {
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  }



  readonly form = this.fb.nonNullable.group({
    itemName: ['', [Validators.required]],
    itemCode: [''],
    itemDescription: [''],
    brandId: [0, [Validators.required]],
    categoryId: [0, [Validators.required]],
    taxId: [0],
    hsn: [''],
    // Like the .NET form, a new item is live from today (the date pickers are hidden for now).
    liveFromDate: [new Date().toISOString().slice(0, 10)],
    liveToDate: [new Date().toISOString().slice(0, 10)],
    itemSortOrderInCategory: [0],
    returnWindowInDays: [{ value: 0, disabled: false }],
    isReturnWindowDays: [false],
    showAvailableQtyIfBelow: [null as number | null],
    isActive: [true],
    isFeatureItem: [false],
    isSoldOut: [false],
    isSerialized: [false],
  });

  constructor() {
    const id = Number(this.route.snapshot.paramMap.get('id') ?? 0);
    this.itemId.set(Number.isNaN(id) ? 0 : id);

    // Preserve the wizard step across the new→saved navigation (the route change
    // recreates this component), so saving on the Variants step lands back there.
    if (this.itemId() && typeof history !== 'undefined') {
      const restored = Number(history.state?.step ?? 0);
      if (restored >= 1 && restored <= this.lastStep) this.step.set(restored);
    }

    this.form.controls.isReturnWindowDays.valueChanges.subscribe((checked) => {
      const ctrl = this.form.controls.returnWindowInDays;
      if (checked) {
        ctrl.setValue(0);
        ctrl.disable();
      } else {
        ctrl.enable();
      }
    });

    this.service.ddlLists().subscribe({
      next: (d) => {
        this.brands.set(d.brands);
        this.categories.set(d.categories);
        this.itemCodeFormat.set(d.itemCodeFormatName);
        this.itemCodeFormatId.set(d.itemCodeFormatId);
        this.itemCount.set(d.itemCount);
        this.currency.set(d.currency);
      },
    });
    this.service.taxes().subscribe({ next: (t) => this.taxes.set(t) });

    if (this.itemId()) {
      this.loadItem();
    } else {
      this.pricing.set([this.blankPricing()]);
      queueMicrotask(() => this.markClean());
      this.priceRanges.set([this.blankPriceRange()]);
      this.service.customFieldList(0).subscribe({ next: (cf) => this.customFields.set(cf) });
    }
  }

  private blankPricing(): ItemPricing {
    return { itemPricingId: 0, mrp: 0, discount: 0, price: 0, cost: 0, startDate: '', endDate: '' };
  }

  loadItem(): void {
    this.loading.set(true);
    this.service.getItem(this.itemId()).subscribe({
      next: (item) => {
        this.form.reset({
          itemName: item.itemName,
          itemCode: item.itemCode,
          itemDescription: item.itemDescription,
          brandId: item.brandId,
          categoryId: item.categoryId,
          taxId: item.taxId,
          hsn: item.hsn,
          liveFromDate: item.liveFromDate,
          liveToDate: item.liveToDate,
          itemSortOrderInCategory: item.itemSortOrderInCategory,
          returnWindowInDays: { value: item.returnWindowInDays ?? 0, disabled: !!item.isReturnWindowDays },
          isReturnWindowDays: !!item.isReturnWindowDays,
          showAvailableQtyIfBelow: item.showAvailableQtyIfBelow ?? null,
          isActive: item.isActive,
          isFeatureItem: item.isFeatureItem,
          isSoldOut: item.isSoldOut,
          isSerialized: item.isSerialized,
        });
        this.pricing.set(item.pricing.length ? item.pricing : [this.blankPricing()]);
        this.initPending = item.categoryId ? 3 : 1; // photos (+ sub-categories, options)
        this.service.getItemWiseImageList(this.itemId()).subscribe({
          next: (images) => { this.media.set(images); this.initDone(); },
          error: () => { this.media.set(item.media); this.initDone(); },
        });
        this.itemSavedOptions = item.variantOptions ?? [];
        this.isPriceRange.set(item.isPriceRange ?? false);
        this.priceRanges.set(item.priceRanges?.length ? item.priceRanges : [this.blankPriceRange()]);
        this.service.customFieldList(this.itemId()).subscribe({ next: (cf) => this.customFields.set(cf) });
        this.service.stockTransactions(this.itemId()).subscribe({ next: (st) => this.stockTransactions.set(st) });
        if (item.categoryId) {
          this.loadSubCategories(item.categoryId, item.subCategoryId);
          this.loadVariantOptions(item.categoryId);
        }
        this.loadVariants();
        this.loading.set(false);
      },
      error: () => this.loading.set(false),
    });
  }

  onCategoryChange(id: number): void {
    this.form.controls.categoryId.setValue(Number(id));
    this.allSubCategories.set([]);
    this.selectedSubCategoryId.set(0);
    this.selectedFamilyId.set(0);
    // category change replaces the available variant options; drop saved selection
    this.itemSavedOptions = [];
    this.optionRows.set([]);
    this.optionsLoaded.set(false);
    if (id) {
      this.loadSubCategories(Number(id));
      this.loadVariantOptions(Number(id));
    } else {
      this.generateItemCode();
    }
  }

  onSubCategoryChange(id: number): void {
    this.selectedSubCategoryId.set(Number(id));
    this.selectedFamilyId.set(0);
    this.generateItemCode();
  }

  onFamilyChange(id: number): void {
    this.selectedFamilyId.set(Number(id));
    this.generateItemCode();
  }

  // ── Inline "Add new" from the Brand/Category/Sub-category/Family dropdowns ──
  readonly quickAddOpen = signal(false);
  readonly quickAddType = signal<'brand' | 'category' | 'subcategory' | 'family' | null>(null);
  readonly quickAddName = signal('');
  readonly quickAddSaving = signal(false);
  readonly quickAddTitle = computed(() => {
    switch (this.quickAddType()) {
      case 'brand': return 'Add New Brand';
      case 'category': return 'Add New Category';
      case 'subcategory': return 'Add New Sub-category';
      case 'family': return 'Add New Family';
      default: return 'Add New';
    }
  });

  openQuickAdd(type: 'brand' | 'category' | 'subcategory' | 'family', seed: string): void {
    if (type === 'subcategory' && !this.form.controls.categoryId.value) {
      this.toast.error('Select a category first.');
      return;
    }
    if (type === 'family' && !this.selectedSubCategoryId()) {
      this.toast.error('Select a sub-category first.');
      return;
    }
    this.quickAddType.set(type);
    this.quickAddName.set((seed || '').trim());
    this.quickAddOpen.set(true);
  }

  saveQuickAdd(): void {
    const type = this.quickAddType();
    const name = this.quickAddName().trim();
    if (!type || !name) {
      this.toast.error('Enter a name.');
      return;
    }
    this.quickAddSaving.set(true);
    const fail = () => {
      this.quickAddSaving.set(false);
      this.toast.error('Could not add. Please try again.');
    };
    const finish = (msg: string) => {
      this.quickAddSaving.set(false);
      this.quickAddOpen.set(false);
      this.toast.success(msg);
    };
    const eq = (a: string) => a.trim().toLowerCase() === name.toLowerCase();

    if (type === 'brand') {
      this.service.addBrand(name).subscribe({
        next: () => this.service.ddlLists().subscribe({
          next: (d) => {
            this.brands.set(d.brands);
            const match = d.brands.find((b) => eq(b.name));
            if (match) this.form.controls.brandId.setValue(match.id);
            finish('Brand added.');
          },
          error: fail,
        }),
        error: fail,
      });
    } else if (type === 'category') {
      this.service.addCategory(name).subscribe({
        next: () => this.service.ddlLists().subscribe({
          next: (d) => {
            this.categories.set(d.categories);
            const match = d.categories.find((c) => eq(c.name));
            if (match) this.onCategoryChange(match.id);
            finish('Category added.');
          },
          error: fail,
        }),
        error: fail,
      });
    } else {
      const categoryId = Number(this.form.controls.categoryId.value);
      const parent = type === 'family' ? this.selectedSubCategoryId() : 0;
      this.service.addSubCategory(name, categoryId, parent).subscribe({
        next: () => this.service.subCategories(categoryId).subscribe({
          next: (list) => {
            this.allSubCategories.set(list);
            const match = list.find((s) => eq(s.name) && (s.parentSubCategoryId ?? 0) === parent);
            if (match) {
              if (type === 'family') {
                this.selectedFamilyId.set(match.id);
              } else {
                this.selectedSubCategoryId.set(match.id);
                this.selectedFamilyId.set(0);
              }
              this.generateItemCode();
            }
            finish(type === 'family' ? 'Family added.' : 'Sub-category added.');
          },
          error: fail,
        }),
        error: fail,
      });
    }
  }

  private loadSubCategories(categoryId: number, activeSubCategoryId: number = 0): void {
    this.service.subCategories(categoryId).subscribe({
      next: (s) => {
        this.allSubCategories.set(s);
        // On a fresh category pick (not when restoring a saved item), inherit the
        // category's default return window — mirrors .NET GetSubCategory setting
        // txtReturnWindow to data[0].returnWindowInDays.
        if (!activeSubCategoryId) {
          this.form.controls.returnWindowInDays.setValue(s[0]?.returnWindowInDays ?? 0);
        }
        if (activeSubCategoryId) {
          const match = s.find((x) => x.id === activeSubCategoryId);
          if (match) {
            if (match.parentSubCategoryId) {
              this.selectedSubCategoryId.set(match.parentSubCategoryId);
              this.selectedFamilyId.set(activeSubCategoryId);
            } else {
              this.selectedSubCategoryId.set(activeSubCategoryId);
              this.selectedFamilyId.set(0);
            }
          } else {
            this.selectedSubCategoryId.set(0);
            this.selectedFamilyId.set(0);
          }
        } else {
          this.selectedSubCategoryId.set(0);
          this.selectedFamilyId.set(0);
        }
        this.generateItemCode();
        this.initDone();
      },
      error: () => this.initDone(),
    });
  }

  private generateItemCode(): void {
    if (this.itemId()) return; // Only auto-generate for new items
    const catId = this.form.controls.categoryId.value;
    if (!catId) {
      this.form.controls.itemCode.setValue('');
      return;
    }

    const catObj = this.categories().find((c) => c.id === catId);
    const catText = catObj ? catObj.name : '';
    const formattedCategoryText = catText.substring(0, 2).toUpperCase();

    const subCatId = this.selectedFamilyId() || this.selectedSubCategoryId() || 0;
    const subCatObj = this.allSubCategories().find((s) => s.id === subCatId);
    const subCatText = subCatObj ? subCatObj.name : '';
    const formattedSubCategoryText = subCatText.substring(0, 2).toUpperCase();

    const itemCount = this.itemCount();
    const formatId = this.itemCodeFormatId();

    let generatedCode = '';
    if (formatId === 2) {
      if (subCatId) {
        generatedCode = `${formattedCategoryText}-${formattedSubCategoryText}-${itemCount}`;
      } else {
        generatedCode = `${formattedCategoryText}-${itemCount}`;
      }
    } else {
      // formats 3 and others
      const currentYear = new Date().getFullYear();
      const formattedYear = currentYear.toString().substring(2, 4);
      if (subCatId) {
        generatedCode = `${formattedCategoryText}-${formattedSubCategoryText}-${formattedYear}-${itemCount}`;
      } else {
        generatedCode = `${formattedCategoryText}-${formattedYear}-${itemCount}`;
      }
    }

    this.form.controls.itemCode.setValue(generatedCode);
  }

  /** Load the category's variant options and merge the item's saved selection. */
  private loadVariantOptions(categoryId: number): void {
    this.loadingOptions.set(true);
    this.service.categoryVariantOptions(categoryId).subscribe({
      next: (available) => {
        const rows: OptionRow[] = available.map((opt) => {
          // match the item's saved option by id or name (the .NET matches by OptionName)
          const saved = this.itemSavedOptions.find(
            (s) =>
              s.variantOptionId === opt.variantOptionId ||
              s.variantName?.toLowerCase() === opt.optionName?.toLowerCase(),
          );
          // selected values are matched by NAME (item value text === category value name)
          const savedByName = new Map(
            (saved?.selectedValues ?? []).map((v) => [v.optionValue.trim().toLowerCase(), v]),
          );
          const singleSelect = !opt.appliedOnVariant;
          let seenSelected = false;
          return {
            variantOptionId: opt.variantOptionId,
            optionName: opt.optionName,
            // The .NET admin hides these checkboxes and always saves them as checked.
            isApplicable: true,
            isFilterable: true,
            singleSelect,
            values: opt.optionValues.map((v) => {
              const match = savedByName.get(v.optionValueName.trim().toLowerCase());
              // Item-level (single-select) options keep only the first saved value.
              let selected = !!match;
              if (selected && singleSelect) {
                if (seenSelected) selected = false;
                else seenSelected = true;
              }
              return {
                optionValueId: v.optionValueId,
                optionValueName: v.optionValueName,
                selected,
                savedValueId: match?.variantOptionValueId ?? 0,
              };
            }),
          };
        });
        this.optionRows.set(rows);
        this.optionsLoaded.set(true);
        this.loadingOptions.set(false);
        this.initDone();
      },
      error: () => { this.loadingOptions.set(false); this.initDone(); },
    });
  }

  loadVariants(): void {
    if (!this.itemId()) return;
    this.loadingVariants.set(true);
    this.service.variants(this.itemId()).subscribe({
      next: (v) => {
        this.variants.set(v);
        this.allVariants.set(v);
        this.applyVariantFilters();
        this.loadingVariants.set(false);
      },
      error: () => this.loadingVariants.set(false),
    });
  }

  /** Everything the user can change on this page, minus the variant-option rows (tracked separately). */
  private snapshot(): string {
    return JSON.stringify({
      form: this.form.getRawValue(),
      pricing: this.pricing(),
      sub: this.selectedSubCategoryId(),
      fam: this.selectedFamilyId(),
      media: this.media().map((m) => m.imageFullPath),
    });
  }

  private optionsSnapshot(): string {
    return JSON.stringify(this.optionRows().map((r) => [r.variantOptionId, r.values.filter((v) => v.selected).map((v) => v.optionValueId)]));
  }

  /** Mark the current state as saved. */
  markClean(): void {
    this.baseline = this.snapshot();
    this.optionsBaseline = this.optionsSnapshot();
  }

  /** True when anything differs from the last loaded/saved state, or photos are waiting to upload. */
  isDirty(): boolean {
    if (!this.baseline || this.loading()) return false;
    return (
      this.localPreviews().length > 0 ||
      this.snapshot() !== this.baseline ||
      (!!this.optionsBaseline && this.optionsSnapshot() !== this.optionsBaseline)
    );
  }

  /** Route guard hook: confirm before leaving with unsaved work. */
  async canLeave(): Promise<boolean> {
    if (!this.isDirty() || this.saving()) return true;
    return this.confirm.ask('You have unsaved changes on this item. Leave without saving?', { confirmLabel: 'Leave', danger: true });
  }

  /** Browser refresh / tab close with unsaved work. */
  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(e: BeforeUnloadEvent): void {
    if (this.isDirty()) e.preventDefault();
  }

  /** Upload every pending photo now (saved items only). */
  uploadAllPending(): void {
    for (const p of [...this.localPreviews()]) this.uploadPendingImage(p.id);
  }

  async discard(): Promise<void> {
    if (this.isDirty()) {
      if (!(await this.confirm.ask('Discard unsaved changes?', { confirmLabel: 'Discard', danger: true }))) return;
    }
    this.markClean(); // already confirmed — don't ask again in the route guard
    this.localPreviews.set([]);
    this.router.navigate(['/catalog/items']);
  }

  openAddVariant(): void {
    this.repoPrefill.set(null);
    this.editingVariantId.set(0);
    this.variantModalOpen.set(true);
  }

  openEditVariant(v: ItemVariantRow): void {
    this.repoPrefill.set(null);
    this.editingVariantId.set(v.itemVariantId);
    this.variantModalOpen.set(true);
  }

  closeVariantModal(): void {
    this.variantModalOpen.set(false);
    this.repoPrefill.set(null);
  }

  onVariantSaved(taxChange: RepoTaxChange | null = null): void {
    this.closeVariantModal();
    this.loadVariants();
    this.applyRepoTaxChange(taxChange);
  }

  /** No-options flow: the picker created and linked the variant itself. */
  onRepoSynced(taxChange: RepoTaxChange | null): void {
    this.repoSyncOpen.set(false);
    this.loadVariants();
    this.applyRepoTaxChange(taxChange);
  }

  /**
   * After a repository link, put the accepted ERP HSN / tax slab on the item. When the page has
   * no other unsaved edits the item is saved straight away; otherwise the fields are only filled
   * in, so the user's other edits are never saved without them pressing Save Item.
   */
  private applyRepoTaxChange(change: RepoTaxChange | null): void {
    if (!change || (change.hsn === null && change.taxId === null)) return;
    const hadOtherEdits = this.isDirty();
    if (change.hsn !== null) this.form.controls.hsn.setValue(change.hsn);
    if (change.taxId !== null) this.form.controls.taxId.setValue(change.taxId);
    if (hadOtherEdits) {
      this.toast.info('HSN/tax filled in from the ERP record. Press Save Item to keep them with your other changes.');
      return;
    }
    this.save();
  }

  /** Options flow: open the new-variant editor filled from the picked ERP record. */
  onRepoPicked(pick: RepoPick): void {
    this.repoSyncOpen.set(false);
    this.repoPrefill.set(pick);
    this.editingVariantId.set(0);
    this.variantModalOpen.set(true);
  }

  async deleteVariant(v: ItemVariantRow): Promise<void> {
    if (!(await this.confirm.ask(`Delete variant "${v.itemVariantName}"?`, { confirmLabel: 'Delete', danger: true }))) return;
    this.service.deleteVariant(v.itemVariantId, this.itemId()).subscribe({
      next: () => {
        this.toast.success('Variant deleted.');
        this.loadVariants();
      },
    });
  }

  toggleOptionApplicable(optionId: number, on: boolean): void {
    this.optionRows.update((rows) =>
      // Ticking Applicable also ticks Filterable by default; it can be unticked afterwards.
      rows.map((r) => (r.variantOptionId === optionId ? { ...r, isApplicable: on, ...(on ? { isFilterable: true } : {}) } : r)),
    );
  }

  toggleOptionFilterable(optionId: number, on: boolean): void {
    this.optionRows.update((rows) =>
      rows.map((r) => (r.variantOptionId === optionId ? { ...r, isFilterable: on } : r)),
    );
  }

  /** Re-read the item's saved option values so freshly saved ones become locked. */
  private refreshSavedOptions(): void {
    this.service.getItem(this.itemId()).subscribe({
      next: (item) => {
        this.itemSavedOptions = item.variantOptions ?? [];
        if (item.categoryId) this.loadVariantOptions(item.categoryId);
        this.loadVariants();
      },
    });
  }

  selectedCount(row: OptionRow): number {
    return row.values.filter((v) => v.selected).length;
  }

  totalSelectedValues(): number {
    return this.optionRows().reduce((n, r) => n + this.selectedCount(r), 0);
  }

  /** A saved variant-level value is locked: variants were generated from it, so it can't be removed. */
  isValueLocked(row: OptionRow, v: { selected: boolean; savedValueId: number }): boolean {
    return !row.singleSelect && v.selected && v.savedValueId > 0;
  }

  toggleOptionValue(optionId: number, valueId: number): void {
    const row = this.optionRows().find((r) => r.variantOptionId === optionId);
    const target = row?.values.find((v) => v.optionValueId === valueId);
    if (row && target && this.isValueLocked(row, target)) {
      this.toast.error(`"${target.optionValueName}" is already saved on this item and can't be unselected.`);
      return;
    }
    this.optionRows.update((rows) =>
      rows.map((r) => {
        if (r.variantOptionId !== optionId) return r;
        return {
          ...r,
          values: r.values.map((v) => {
            if (v.optionValueId === valueId) return { ...v, selected: !v.selected };
            // Single-select (item-level) options: picking one clears the others.
            return r.singleSelect ? { ...v, selected: false } : v;
          }),
        };
      }),
    );
  }

  // --- Tiered Pricing (Price Range) ---
  private blankPriceRange(): ItemPriceRange {
    return { itemPriceChartId: 0, fromQty: 1, toQty: 1, price: 0, fromDate: '', toDate: '' };
  }

  addPriceRange(): void {
    this.priceRanges.update((list) => [...list, this.blankPriceRange()]);
  }

  removePriceRange(index: number): void {
    this.priceRanges.update((list) => (list.length > 1 ? list.filter((_, i) => i !== index) : list));
  }

  updatePriceRange(index: number, field: keyof ItemPriceRange, value: string | number): void {
    this.priceRanges.update((list) =>
      list.map((pr, i) => (i === index ? { ...pr, [field]: value } : pr))
    );
  }

  // --- Dynamic Custom Fields ---
  updateCustomFieldIsShow(index: number, isShow: boolean): void {
    this.customFields.update((list) =>
      list.map((c, i) => (i === index ? { ...c, isShow } : c))
    );
  }

  updateCustomFieldValue(index: number, value: string): void {
    this.customFields.update((list) =>
      list.map((c, i) => (i === index ? { ...c, fieldValue: value } : c))
    );
  }

  updateCustomFieldOptionChecked(fieldIdx: number, optIdx: number, checked: boolean): void {
    this.customFields.update((list) =>
      list.map((c, i) => {
        if (i !== fieldIdx) return c;
        const updatedFields = c.fields.map((f: CustomFieldOption, j: number) =>
          j === optIdx ? { ...f, selected: checked } : f
        );
        return { ...c, fields: updatedFields };
      })
    );
  }

  // --- Pricing rows ---
  addPricing(): void {
    this.pricing.update((list) => [...list, this.blankPricing()]);
  }

  removePricing(index: number): void {
    this.pricing.update((list) => (list.length > 1 ? list.filter((_, i) => i !== index) : list));
  }

  updatePricing(index: number, field: keyof ItemPricing, value: string | number): void {
    let numVal = Number(value) || 0;
    this.pricing.update((list) =>
      list.map((p, i) => {
        if (i !== index) return p;

        let updated = { ...p, [field]: value };

        const mrp = Number(field === 'mrp' ? numVal : updated.mrp) || 0;
        let discount = Number(field === 'discount' ? numVal : updated.discount) || 0;
        let price = Number(field === 'price' ? numVal : updated.price) || 0;

        if (field === 'mrp') {
          if (discount > 0) {
            price = mrp - (mrp * discount) / 100;
            updated.price = Number(price.toFixed(2));
          } else {
            updated.price = mrp;
          }
        } else if (field === 'discount') {
          if (discount > 100) {
            discount = 100;
            updated.discount = 100;
          } else if (discount < 0) {
            discount = 0;
            updated.discount = 0;
          }
          price = mrp - (mrp * discount) / 100;
          updated.price = Number(price.toFixed(2));
        } else if (field === 'price') {
          if (price > mrp && mrp > 0) {
            price = mrp;
            updated.price = mrp;
          }
          if (mrp > 0) {
            discount = ((mrp - price) / mrp) * 100;
            updated.discount = Number(discount.toFixed(2));
          }
        }

        return updated;
      }),
    );
  }

  // --- Media ---
  onFilesSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.addFiles(input.files);
    input.value = '';
  }

  onDropFiles(event: DragEvent): void {
    event.preventDefault();
    this.addFiles(event.dataTransfer?.files ?? null);
  }

  private addFiles(files: FileList | null): void {
    if (!files || files.length === 0) return;

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (!file.type.startsWith('image/')) {
        this.toast.error(`"${file.name}" is not an image file.`);
        continue;
      }

      const id = Math.random().toString(36).substring(2);
      const reader = new FileReader();
      reader.onload = () => {
        this.localPreviews.update((list) => [
          ...list,
          { id, file, dataUrl: reader.result as string },
        ]);
      };
      reader.readAsDataURL(file);
    }
  }

  removeLocalPreview(id: string): void {
    this.localPreviews.update((list) => list.filter((p) => p.id !== id));
  }

  clearUploadsState(): void {
    this.localPreviews.set([]);
    this.uploading.set(false);
    this.uploadProgress.set(0);
  }

  uploadFile(file: File): Observable<string> {
    return this.uploader.upload(file, { entityType: 'Item' }).pipe(
      map((progress) => (progress.done ? progress.url || '' : '')),
      filter((url): url is string => !!url),
      take(1)
    );
  }

  uploadPendingImage(previewId: string): void {
    const list = this.localPreviews();
    const item = list.find((p) => p.id === previewId);
    if (!item || item.uploading) return;

    this.localPreviews.update((curr) =>
      curr.map((p) => (p.id === previewId ? { ...p, uploading: true, progress: 10 } : p))
    );

    this.uploader.upload(item.file, { entityType: 'Item' }).subscribe({
      next: (p) => {
        this.localPreviews.update((curr) =>
          curr.map((x) => (x.id === previewId ? { ...x, progress: p.progress } : x))
        );

        if (p.done) {
          if (p.url) {
            this.linkUploadedImage(p.url, previewId);
          } else {
            this.toast.error('Upload finished but no URL was returned.');
            this.resetPreviewState(previewId);
          }
        }
      },
      error: (err) => {
        console.error('Individual image upload failed:', err);
        this.toast.error('Image upload failed.');
        this.resetPreviewState(previewId);
      },
    });
  }

  resetPreviewState(previewId: string): void {
    this.localPreviews.update((curr) =>
      curr.map((p) => (p.id === previewId ? { ...p, uploading: false, progress: 0 } : p))
    );
  }

  linkUploadedImage(url: string, previewId: string): void {
    const lastSlashIdx = url.lastIndexOf('/');
    const filePath = url.slice(0, lastSlashIdx + 1);
    const fileName = url.slice(lastSlashIdx + 1);

    if (this.itemId() > 0) {
      this.service
        .addImage({
          AlterText: this.form.controls.itemName.value || 'Item Image',
          Name: fileName,
          Medium: fileName,
          Thumbnail: fileName,
          Description: fileName,
          FilePath: filePath,
          Title: fileName,
          EntityType: 'Item',
          EntitySubType: ITEM_IMAGE_SUBTYPE,
          Height: 0,
          Width: 0,
          CompanyId: this.service['auth'].companyId(),
          IsActive: true,
          ExternalEntityId: this.itemId(),
          IsAllocated: true,
        })
        .subscribe({
          next: (res) => {
            const imageId = Number(res?.data?.imageId ?? 0);
            this.media.update((list) => [...list, { imageId, imageFullPath: url }]);
            this.localPreviews.update((list) => list.filter((p) => p.id !== previewId));
            this.toast.success('Image uploaded and linked.');
          },
          error: () => {
            this.toast.error('Image uploaded but failed to link to item.');
            this.resetPreviewState(previewId);
          },
        });
    } else {
      this.newImagesToLink.push(url);
      this.media.update((list) => [...list, { imageId: 0, imageFullPath: url }]);
      this.localPreviews.update((list) => list.filter((p) => p.id !== previewId));
      this.toast.success('Image uploaded and queued.');
    }
  }

  addMedia(url: string): void {
    if (!url) return;
    const lastSlashIdx = url.lastIndexOf('/');
    const filePath = url.slice(0, lastSlashIdx + 1);
    const fileName = url.slice(lastSlashIdx + 1);

    if (this.itemId() > 0) {
      this.service
        .addImage({
          AlterText: this.form.controls.itemName.value || 'Item Image',
          Name: fileName,
          Medium: fileName,
          Thumbnail: fileName,
          Description: fileName,
          FilePath: filePath,
          Title: fileName,
          EntityType: 'Item',
          EntitySubType: ITEM_IMAGE_SUBTYPE,
          Height: 0,
          Width: 0,
          CompanyId: this.service['auth'].companyId(),
          IsActive: true,
          ExternalEntityId: this.itemId(),
          IsAllocated: true,
        })
        .subscribe({
          next: (res) => {
            const imageId = Number(res?.data?.imageId ?? 0);
            this.media.update((list) => [...list, { imageId, imageFullPath: url }]);
            this.toast.success('Image linked to item.');
          },
          error: () => this.toast.error('Image uploaded but failed to link to item.'),
        });
    } else {
      this.newImagesToLink.push(url);
      this.media.update((list) => [...list, { imageId: 0, imageFullPath: url }]);
    }
  }

  removeMedia(img: ItemImage): void {
    if (img.imageId > 0) {
      this.service.deleteImage(img.imageId).subscribe({
        next: () => {
          this.media.update((list) => list.filter((m) => m.imageId !== img.imageId));
          this.toast.success('Image unlinked.');
        },
        error: () => this.toast.error('Failed to delete image.'),
      });
    } else {
      this.newImagesToLink = this.newImagesToLink.filter((url) => url !== img.imageFullPath);
      this.media.update((list) => list.filter((m) => m.imageFullPath !== img.imageFullPath));
    }
  }

  save(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.toast.error('Fill in the required item details.');
      return;
    }
    if (!(this.form.controls.itemCode.value ?? '').trim()) {
      this.toast.error('Item Code is required.');
      return;
    }
    if (!this.pricing().length) {
      this.toast.error('At least one Pricing required.');
      return;
    }
    for (const p of this.pricing()) {
      const blank = (x: unknown) => x === null || x === undefined || (x as unknown) === '';
      if (blank(p.mrp)) return void this.toast.error('MRP is required.');
      if (blank(p.discount)) return void this.toast.error('Discount is required.');
      if (blank(p.price)) return void this.toast.error('Price is required.');
      if (blank(p.cost)) return void this.toast.error('Actual Cost Per Item is required.');
    }

    if (this.localPreviews().length > 0) {
      this.saving.set(true);
      this.uploading.set(true);
      this.uploadProgress.set(10);
      const files = this.localPreviews().map((p) => p.file);
      const uploadObs = files.map((file) => this.uploadFile(file));

      forkJoin(uploadObs).subscribe({
        next: (urls) => {
          this.uploadProgress.set(100);
          if (this.itemId() > 0) {
            // Existing item: link them to DB immediately
            const linkObs = urls.map((url) => {
              const lastSlashIdx = url.lastIndexOf('/');
              const filePath = url.slice(0, lastSlashIdx + 1);
              const fileName = url.slice(lastSlashIdx + 1);
              return this.service.addImage({
                AlterText: this.form.controls.itemName.value || 'Item Image',
                Name: fileName,
                Medium: fileName,
                Thumbnail: fileName,
                Description: fileName,
                FilePath: filePath,
                Title: fileName,
                EntityType: 'Item',
                EntitySubType: ITEM_IMAGE_SUBTYPE,
                Height: 0,
                Width: 0,
                CompanyId: this.service['auth'].companyId(),
                IsActive: true,
                ExternalEntityId: this.itemId(),
                IsAllocated: true,
              });
            });

            forkJoin(linkObs).subscribe({
              next: (resList) => {
                resList.forEach((res, i) => {
                  const imageId = Number(res?.data?.imageId ?? 0);
                  this.media.update((list) => [...list, { imageId, imageFullPath: urls[i] }]);
                });
                this.toast.success('Images uploaded and linked.');
                this.clearUploadsState();
                this.submitSaveItem();
              },
              error: () => {
                this.toast.error('Images uploaded but failed to link to item.');
                this.clearUploadsState();
                this.submitSaveItem();
              },
            });
          } else {
            // New item: buffer them for linkage after save completes
            urls.forEach((url) => {
              this.newImagesToLink.push(url);
              this.media.update((list) => [...list, { imageId: 0, imageFullPath: url }]);
            });
            this.toast.success('Images uploaded.');
            this.clearUploadsState();
            this.submitSaveItem();
          }
        },
        error: (err) => {
          this.saving.set(false);
          this.uploading.set(false);
          this.uploadProgress.set(0);
          console.error('Product multi-upload failed:', err);
          this.toast.error('Product images upload failed.');
        },
      });
    } else {
      this.submitSaveItem();
    }
  }

  submitSaveItem(): void {
    this.saving.set(true);
    const v = this.form.getRawValue();
    const payload: ItemDetail = {
      itemId: this.itemId(),
      brandId: Number(v.brandId),
      categoryId: Number(v.categoryId),
      subCategoryId: this.selectedFamilyId() || this.selectedSubCategoryId() || 0,
      itemName: v.itemName,
      itemCode: v.itemCode,
      itemDescription: v.itemDescription,
      liveFromDate: v.liveFromDate || new Date().toISOString().slice(0, 10),
      liveToDate: v.liveToDate || new Date().toISOString().slice(0, 10),
      itemSortOrderInCategory: Number(v.itemSortOrderInCategory),
      isActive: v.isActive,
      isFeatureItem: v.isFeatureItem,
      isSoldOut: v.isSoldOut,
      isSerialized: v.isSerialized,
      taxId: Number(v.taxId),
      hsn: v.hsn,
      showAvailableQtyIfBelow: v.showAvailableQtyIfBelow === null || (v.showAvailableQtyIfBelow as unknown) === '' ? null : Number(v.showAvailableQtyIfBelow),
      returnWindowInDays: Number(v.returnWindowInDays) || null,
      isReturnWindowDays: v.isReturnWindowDays === true,
      pricing: this.pricing().map((p) => {
        // The .NET admin hides the pricing dates and always sends today .. today + 2 years.
        const today = new Date();
        const startDate = today.toISOString().slice(0, 10);
        const endDate = new Date(today.getFullYear() + 2, today.getMonth(), today.getDate()).toISOString().slice(0, 10);
        return {
          ...p,
          mrp: Number(p.mrp),
          discount: Number(p.discount),
          price: Number(p.price),
          cost: Number(p.cost),
          startDate,
          endDate,
        };
      }),
      media: [],
      variantOptions: this.optionRows().map((r, idx) => ({
        variantOptionId: r.variantOptionId,
        variantName: r.optionName,
        defaultDisplayOrder: idx + 1,
        isApplicable: r.isApplicable,
        isFilterable: r.isFilterable,
        selectedValues: r.values
          .filter((v) => v.selected)
          .map((v, i) => ({
            optionValueId: v.optionValueId,
            variantOptionValueId: v.savedValueId,
            optionValue: v.optionValueName,
            displayOrder: i + 1,
            colorCode: '',
          })),
      })),
      isPriceRange: this.isPriceRange(),
      priceRanges: this.priceRanges().map((pr) => ({
        ...pr,
        fromQty: Number(pr.fromQty),
        toQty: Number(pr.toQty),
        price: Number(pr.price),
      })),
      customFields: this.customFields(),
    };
    this.service.save(payload).subscribe({
      next: (res: any) => {
        this.saving.set(false);
        if (res && res.status === false) {
          this.toast.error(res.message || 'Could not save the item. Please try again.');
          return;
        }
        const data = res?.data as Record<string, unknown> | null;
        const savedId = Number(data?.['itemId'] ?? data?.['ItemId'] ?? data?.['Itemid'] ?? data?.['itemid'] ?? 0);

        if (savedId > 0) {
          this.markClean(); // saved — nothing pending any more (also lets the post-create navigation pass the guard)
          if (!this.itemId() && this.newImagesToLink.length > 0) {
            this.linkNewImages(savedId);
          } else {
            const wasNew = !this.itemId();
            this.toast.success(wasNew ? 'Item created.' : 'Item updated.');
            if (!wasNew) this.refreshSavedOptions();
            if (wasNew) {
              this.itemId.set(savedId);
              this.router.navigate(['/catalog/items', savedId], { replaceUrl: true, state: { step: this.step() } });
            }
          }
        } else if (savedId === -1) {
          this.toast.error('An item with this name already exists in this brand.');
        } else if (savedId === 0) {
          this.toast.error('Item code "' + this.form.controls.itemCode.value + '" already exists. Use a unique item code.');
        } else {
          this.toast.error('Could not save the item. Please try again.');
        }
      },
      error: () => {
        this.saving.set(false);
        this.toast.error('Could not save the item. Please try again.');
      },
    });
  }

  linkNewImages(itemId: number): void {
    const obs = this.newImagesToLink.map((url) => {
      const lastSlashIdx = url.lastIndexOf('/');
      const filePath = url.slice(0, lastSlashIdx + 1);
      const fileName = url.slice(lastSlashIdx + 1);
      return this.service.addImage({
        AlterText: this.form.controls.itemName.value || 'Item Image',
        Name: fileName,
        Medium: fileName,
        Thumbnail: fileName,
        Description: fileName,
        FilePath: filePath,
        Title: fileName,
        EntityType: 'Item',
        EntitySubType: ITEM_IMAGE_SUBTYPE,
        Height: 0,
        Width: 0,
        CompanyId: this.service['auth'].companyId(),
        IsActive: true,
        ExternalEntityId: itemId,
        IsAllocated: true,
      });
    });
    forkJoin(obs).subscribe({
      next: () => {
        this.toast.success('Item created and images linked.');
        this.newImagesToLink = [];
        this.itemId.set(itemId);
        this.router.navigate(['/catalog/items', itemId], { replaceUrl: true, state: { step: this.step() } });
      },
      error: () => {
        this.toast.error('Item saved but some images failed to link.');
        this.newImagesToLink = [];
        this.itemId.set(itemId);
        this.router.navigate(['/catalog/items', itemId], { replaceUrl: true, state: { step: this.step() } });
      },
    });
  }

  // --- Variants Filtering ---
  updateVariantFilter(variantOptionId: number, valueId: number): void {
    this.variantFilters.update((prev) => ({ ...prev, [variantOptionId]: Number(valueId) }));
    this.applyVariantFilters();
  }

  clearVariantFilters(): void {
    this.variantFilters.set({});
    this.applyVariantFilters();
  }

  applyVariantFilters(): void {
    const filters = this.variantFilters();
    const activeFilterNames: string[] = [];
    const activeFilterValIds: number[] = [];

    for (const optId of Object.keys(filters)) {
      const valId = Number(filters[Number(optId)]);
      if (valId > 0) {
        activeFilterValIds.push(valId);
        const row = this.optionRows().find((r) => r.variantOptionId === Number(optId));
        if (row) {
          const valObj = row.values.find((val) => val.optionValueId === valId);
          if (valObj) {
            activeFilterNames.push(valObj.optionValueName);
          }
        }
      }
    }

    if (activeFilterValIds.length === 0) {
      this.variants.set(this.allVariants());
      return;
    }

    const filtered = this.allVariants().filter((v) => {
      // 1. Try matching by ID first
      const rawIds = v.variantOptionValueIds || '';
      if (rawIds.trim()) {
        const variantValIds = rawIds
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map(Number);
        
        const matchesAllIds = activeFilterValIds.every((filterValId) => 
          variantValIds.includes(filterValId)
        );
        if (matchesAllIds) return true;
      }

      // 2. Fallback: match by option value names against the variant name path parts
      const nameParts = v.itemVariantName
        .split('/')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

      return activeFilterNames.every((valName) => 
        nameParts.includes(valName.toLowerCase())
      );
    });

    this.variants.set(filtered);
  }

  // --- Variant Image Mapping Modal ---
  /** Images offered in the "assign to variant" popup (fetched fresh each time, like the .NET GetItemImageDetailDtl). */
  readonly mapImages = signal<ItemImage[]>([]);
  readonly loadingMapImages = signal(false);

  openVariantImageMap(variant: ItemVariantRow): void {
    this.selectedVariantForImage.set(variant);
    this.variantImageSelection.set([]);
    this.mapImages.set(this.media().filter((m) => m.imageId > 0));
    this.loadingMapImages.set(true);
    this.showImageMapModal.set(true);

    forkJoin({
      images: this.service.getItemWiseImageList(this.itemId()).pipe(catchError(() => of(null))),
      selected: this.service.getVariantImageDtl(this.itemId(), variant.itemVariantId).pipe(catchError(() => of([] as number[]))),
    }).subscribe(({ images, selected }) => {
      if (images) {
        this.mapImages.set(images.filter((m) => m.imageId > 0));
      } else if (!this.mapImages().length) {
        this.toast.error('Could not load the item images.');
      }
      this.variantImageSelection.set(selected);
      this.loadingMapImages.set(false);
    });
  }

  closeImageMapModal(): void {
    this.showImageMapModal.set(false);
    this.selectedVariantForImage.set(null);
  }

  toggleImageSelect(imageId: number): void {
    const current = this.variantImageSelection();
    if (current.includes(imageId)) {
      this.variantImageSelection.set(current.filter((id) => id !== imageId));
    } else {
      this.variantImageSelection.set([...current, imageId]);
    }
  }

  saveImageMapping(): void {
    const v = this.selectedVariantForImage();
    if (!v) return;

    this.savingImageMapping.set(true);
    this.service.saveVariantImages(this.itemId(), v.itemVariantId, this.variantImageSelection()).subscribe({
      next: () => {
        this.savingImageMapping.set(false);
        this.showImageMapModal.set(false);
        this.toast.success('Images assigned to variant successfully.');
        this.loadVariants();
      },
      error: (e: { message?: string }) => {
        this.savingImageMapping.set(false);
        this.toast.error(e?.message ? `Failed to assign images: ${e.message}` : 'Failed to assign images to variant.');
      },
    });
  }
}
